import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TintaMath = require('../client/js/curve-math.js');
const TintaCodec = require('../client/js/acv-codec.js');
const TintaRaster = require('../client/js/raster-engine.js');

test('identity curve produces exact linear LUT', () => {
  const lut = TintaMath.buildLUT(TintaMath.defaultPoints(), 'smooth');
  assert.equal(lut.length, 256);
  assert.equal(lut[0], 0);
  assert.equal(lut[255], 1);
  assert.ok(Math.abs(lut[128] - 128 / 255) < 1e-6);
  assert.equal(TintaMath.isIdentityCurve(TintaMath.defaultPoints()), true);
});

test('Fritsch-Carlson monotone spline stays monotonic with zero overshoot', () => {
  const pts = [
    { x: 0, y: 0 },
    { x: 0.25, y: 0.1 },
    { x: 0.75, y: 0.9 },
    { x: 1, y: 1 }
  ];
  const lut = TintaMath.buildLUT(pts, 'smooth');
  for (let i = 1; i < lut.length; i++) {
    assert.ok(
      lut[i] >= lut[i - 1] - 1e-9,
      `LUT must be non-decreasing at index ${i}: ${lut[i - 1]} -> ${lut[i]}`
    );
    assert.ok(lut[i] >= 0 && lut[i] <= 1, 'LUT output must stay within [0, 1]');
  }
  // Passes through interior knots
  const evalFn = TintaMath.createEvaluator(pts, 'smooth');
  assert.ok(Math.abs(evalFn(0.25) - 0.1) < 1e-6);
  assert.ok(Math.abs(evalFn(0.75) - 0.9) < 1e-6);
});

test('linear interpolation mode produces exact piecewise straight segments', () => {
  const pts = [
    { x: 0, y: 0 },
    { x: 0.5, y: 0.8 },
    { x: 1, y: 1 }
  ];
  const evalFn = TintaMath.createEvaluator(pts, 'linear');
  assert.ok(Math.abs(evalFn(0.25) - 0.4) < 1e-6);
  assert.ok(Math.abs(evalFn(0.75) - 0.9) < 1e-6);
});

test('endpoint clipping clamps values outside [x0, xn]', () => {
  const pts = [
    { x: 0.2, y: 0.1 },
    { x: 0.8, y: 0.9 }
  ];
  const evalFn = TintaMath.createEvaluator(pts, 'smooth');
  assert.ok(Math.abs(evalFn(0) - 0.1) < 1e-6);
  assert.ok(Math.abs(evalFn(0.15) - 0.1) < 1e-6);
  assert.ok(Math.abs(evalFn(0.85) - 0.9) < 1e-6);
  assert.ok(Math.abs(evalFn(1) - 0.9) < 1e-6);
});

test('channel LUT composition stacks channel curve and master curve', () => {
  const curves = TintaMath.createDefaultCurves('CMYK');
  curves.master = [
    { x: 0, y: 0 },
    { x: 0.5, y: 0.25 },
    { x: 1, y: 1 }
  ];
  curves.c = [
    { x: 0, y: 0 },
    { x: 0.5, y: 0.5 },
    { x: 1, y: 1 }
  ];
  const luts = TintaMath.buildChannelLUTs('CMYK', curves, 'linear');
  assert.ok(Math.abs(TintaMath.sampleLUT(luts.c, 0.5) - 0.25) < 0.01);
});

test('computeAutoCurve stretches clipped histogram endpoints', () => {
  const hist = new Array(64).fill(0);
  for (let i = 10; i <= 50; i++) hist[i] = 5;
  const pts = TintaMath.computeAutoCurve(hist, 0.01);
  assert.equal(pts.length, 2);
  assert.ok(pts[0].x > 0.1 && pts[0].x < 0.25);
  assert.ok(pts[1].x > 0.7 && pts[1].x < 0.9);
  assert.equal(pts[0].y, 0);
  assert.equal(pts[1].y, 1);
});

test('Photoshop .acv binary encode/decode round-trip preserves CMYK curves', () => {
  const curves = TintaMath.createDefaultCurves('CMYK');
  curves.master = [
    { x: 0, y: 0 },
    { x: 0.25, y: 0.18 },
    { x: 0.75, y: 0.82 },
    { x: 1, y: 1 }
  ];
  curves.c = [
    { x: 0, y: 0.05 },
    { x: 0.5, y: 0.6 },
    { x: 1, y: 1 }
  ];

  const acvBytes = TintaCodec.encodeACV('CMYK', curves);
  assert.ok(acvBytes instanceof Uint8Array);
  assert.ok(acvBytes.byteLength > 10);

  const decoded = TintaCodec.decodeACV(acvBytes, 'CMYK');
  assert.equal(decoded.colorMode, 'CMYK');
  assert.equal(decoded.curves.master.length, 4);
  assert.ok(Math.abs(decoded.curves.master[1].x - 0.25) < 0.01);
  assert.ok(Math.abs(decoded.curves.master[1].y - 0.18) < 0.01);
  assert.equal(decoded.curves.c.length, 3);
  assert.ok(Math.abs(decoded.curves.c[1].y - 0.6) < 0.01);
});

test('.tinta.json encode/decode round-trip preserves full state', () => {
  const state = {
    colorMode: 'RGB',
    interpolation: 'linear',
    curves: TintaMath.PRESETS.sCurve.curves('RGB')
  };
  const json = TintaCodec.encodeJSON(state);
  const decoded = TintaCodec.decodeJSON(json);
  assert.equal(decoded.colorMode, 'RGB');
  assert.equal(decoded.interpolation, 'linear');
  assert.equal(decoded.curves.master.length, 4);
});

test('5% step quantization rounds all LUT outputs to exact 5% multiples', () => {
  const curves = TintaMath.PRESETS.sCurve.curves('CMYK');
  const luts = TintaMath.buildChannelLUTs('CMYK', curves, 'smooth', true);
  for (const ch of ['c', 'm', 'y', 'k']) {
    for (let i = 0; i < luts[ch].length; i++) {
      const pct = luts[ch][i] * 100;
      const rem = Math.abs(pct - Math.round(pct / 5) * 5);
      assert.ok(rem < 1e-6, `Expected 5% step for ${ch}[${i}], got ${pct}`);
    }
  }
});

test('TintaRaster grades pixels with RGB curves, Luminosity mode, Temp, and preserves alpha', () => {
  const src = { data: new Uint8ClampedArray([120, 80, 40, 255, 200, 100, 50, 128, 10, 20, 30, 0]) };
  const dst = { data: new Uint8ClampedArray(src.data.length) };
  const curves = TintaMath.PRESETS.liftMidtones.curves('RGB');

  TintaRaster.gradeImageData(src, dst, {
    colorMode: 'RGB',
    curves,
    interpolation: 'smooth',
    step5: false,
    luminosityOnly: true,
    temp: 20,
    tint: 0,
    vibrance: 15,
    saturation: 0,
    til: 400,
    autoClampTil: false
  });

  // Alpha channel preserved exactly
  assert.equal(dst.data[3], 255);
  assert.equal(dst.data[7], 128);
  assert.equal(dst.data[11], 0);
  // Midtone pixel brightened by liftMidtones + warmed by temp
  assert.ok(dst.data[0] > src.data[0], `Expected R to rise: ${src.data[0]} -> ${dst.data[0]}`);
});

test('TintaRaster extracts valid 64-bin pixel histogram', () => {
  const img = { data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]) };
  const hist = TintaRaster.extractHistogram(img);
  assert.equal(hist.r.length, 64);
  assert.equal(hist.c.length, 64);
  assert.equal(hist.r[63], 1);
  assert.equal(hist.g[63], 1);
  assert.equal(hist.b[63], 1);
});

test('Levels + B&W + Split-Toning + Film Grain pipeline runs cleanly on pixels', () => {
  const src = {
    width: 2,
    height: 2,
    data: new Uint8ClampedArray([
      40, 60, 120, 255,
      128, 128, 128, 255,
      210, 190, 150, 255,
      250, 250, 250, 255
    ])
  };
  const dst = { data: new Uint8ClampedArray(src.data.length) };
  TintaRaster.gradeImageData(src, dst, {
    colorMode: 'RGB',
    curves: TintaMath.createDefaultCurves('RGB'),
    interpolation: 'smooth',
    step5: false,
    levels: { blackIn: 5, gamma: 1.2, whiteIn: 5, shadows: 20, highlights: -15 },
    bw: { enabled: true, r: 0.3, g: 0.59, b: 0.11 },
    splitTone: { enabled: true, shadowHue: 210, shadowSat: 35, highlightHue: 40, highlightSat: 30, balance: 0 },
    grain: { amount: 40, size: 1, mono: true, vignette: -20 },
    softProofCmyk: true
  });
  // All pixels must remain valid 0..255 with alpha intact
  for (let i = 0; i < dst.data.length; i += 4) {
    assert.equal(dst.data[i + 3], 255);
  }
  // Shadow pixel should pick up cool blue split-tone (B > R)
  assert.ok(dst.data[2] > dst.data[0], `Expected cool shadow tint (B>R), got R=${dst.data[0]} B=${dst.data[2]}`);
});

test('Selective Color shifts only Reds without altering pure Blue pixels', () => {
  const src = { width: 2, height: 1, data: new Uint8ClampedArray([220, 30, 30, 255, 20, 40, 230, 255]) };
  const dst = { data: new Uint8ClampedArray(src.data.length) };
  TintaRaster.gradeImageData(src, dst, {
    colorMode: 'RGB',
    curves: TintaMath.createDefaultCurves('RGB'),
    interpolation: 'smooth',
    selectiveColor: { active: true, ranges: { reds: { c: 40, m: 0, y: 0, k: 0 } } }
  });
  assert.ok(dst.data[0] < src.data[0] - 40, 'Red pixel should lose R when Cyan is added to Reds');
  assert.equal(dst.data[4], 20);
  assert.equal(dst.data[5], 40);
  assert.equal(dst.data[6], 230);
});

test('True Gradient Map maps darks to c0 and highlights to c2', () => {
  const src = { width: 2, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]) };
  const dst = { data: new Uint8ClampedArray(src.data.length) };
  TintaRaster.gradeImageData(src, dst, {
    colorMode: 'RGB',
    curves: TintaMath.createDefaultCurves('RGB'),
    interpolation: 'smooth',
    gradientMap: { enabled: true, reverse: false, mix: 100, c0: [15, 28, 63], c1: [200, 90, 106], c2: [245, 230, 200] }
  });
  assert.equal(dst.data[0], 15);
  assert.equal(dst.data[1], 28);
  assert.equal(dst.data[2], 63);
  assert.equal(dst.data[4], 245);
  assert.equal(dst.data[5], 230);
  assert.equal(dst.data[6], 200);
});

test('Native C++20 binary grades 100x100 RGBA buffer via raster-engine bridge', () => {
  assert.equal(TintaRaster.hasNativeCore(), true, 'Expected compiled bin/tinta-core');
  const w = 100, h = 100;
  const src = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  for (let i = 0; i < src.data.length; i += 4) {
    src.data[i] = 220; src.data[i + 1] = 40; src.data[i + 2] = 40; src.data[i + 3] = 255;
  }
  const dst = { data: new Uint8ClampedArray(src.data.length) };
  TintaRaster.gradeImageData(src, dst, {
    colorMode: 'RGB',
    curves: TintaMath.PRESETS.sCurve.curves('RGB'),
    interpolation: 'smooth',
    selectiveColor: { active: true, ranges: { reds: { c: 30, m: 0, y: 0, k: 0 } } },
    grain: { amount: 20, size: 1, mono: true, vignette: -15, halation: 10 }
  });
  assert.equal(dst.data[3], 255);
  assert.ok(dst.data[0] !== src.data[0], 'Expected native C++20 engine to grade pixels');
});
