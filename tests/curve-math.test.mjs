import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TintaMath = require('../client/js/curve-math.js');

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
