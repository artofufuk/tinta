import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { TintaMath, photoParams } from './support/grade-params.mjs';

// Both engines grade the same pixels: photos of at least 4096 pixels go to the native core,
// smaller ones stay in JavaScript, so the JavaScript result is put together from single rows.
const require = createRequire(import.meta.url);
const TintaRaster = require('../client/js/raster-engine.js');
const skip = !TintaRaster.hasNativeCore() && 'build it first: make -C core';

const WIDTH = 128, HEIGHT = 96;
const pixels = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
for (let i = 0, seed = 7; i < pixels.length; i++) {
  seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
  pixels[i] = i % 4 === 3 ? (i % 52 === 3 ? seed >>> 30 : 255) : seed >>> 24;
}

const duotone = { enabled: true, reverse: false, mix: 70, c0: [22, 34, 56], c1: [200, 90, 106], c2: [245, 230, 200] };
const cases = {
  'levels and film curves': { preset: 'cinestill', levels: { blackIn: 5, gamma: 1.4, whiteIn: 8, shadows: 30, highlights: -20 } },
  '5% steps': { preset: 'sCurve', step5: true },
  'luminosity': { preset: 'strongContrast', luminosityOnly: true },
  'ink limit': { preset: 'deepenMidtones', autoClampTil: true, til: 180, maxK: 90 },
  'temperature, vibrance and hue': { temp: 40, tint: -25, vibrance: 60, saturation: -20, hueShift: 75 },
  'black and white mixer': { bw: { enabled: true, r: 0.6, g: 0.3, b: 0.1 } },
  'split toning': { splitTone: { enabled: true, shadowHue: 0, shadowSat: 60, highlightHue: 40, highlightSat: 40, balance: 30 } },
  'wheels': { wheels: { liftX: 0.3, liftY: 0.2, gammaX: -0.4, gammaY: 0.1, gainX: 0.2, gainY: -0.6 } },
  'halation before selective color and gradient map': {
    grain: { amount: 0, halation: 80 }, gradientMap: duotone,
    selectiveColor: { active: true, ranges: { reds: { c: 50, m: 0, y: 10, k: 5 }, whites: { c: -20, m: 4, y: 0, k: 9 }, neutrals: { c: 3, m: 0, y: 0, k: -8 } } },
  },
  'reversed gradient map and soft proof': { gradientMap: { ...duotone, reverse: true }, softProofCmyk: true },
};

test('native core and JavaScript grade alike', { skip }, () => {
  for (const mode of ['RGB', 'CMYK']) {
    for (const [name, { preset = 'linear', ...extra }] of Object.entries(cases)) {
      const params = photoParams(mode, { curves: TintaMath.PRESETS[preset].curves(mode), ...extra });
      const native = { data: new Uint8ClampedArray(pixels.length) };
      TintaRaster.gradeImageData({ width: WIDTH, height: HEIGHT, data: pixels }, native, params);
      let different = 0;
      for (let y = 0; y < HEIGHT; y++) {
        const begin = y * WIDTH * 4, end = begin + WIDTH * 4;
        const row = { data: new Uint8ClampedArray(WIDTH * 4) };
        TintaRaster.gradeImageData({ width: WIDTH, height: 1, data: pixels.subarray(begin, end) }, row, params);
        for (let i = 0; i < row.data.length; i++) {
          const off = Math.abs(row.data[i] - native.data[begin + i]);
          assert.ok(off <= 1, `${mode} ${name}: ${row.data[i]} and ${native.data[begin + i]}`);
          different += off;
        }
      }
      assert.ok(different < pixels.length / 500, `${mode} ${name}: ${different} values differ`);
    }
  }
});

test('native core draws the same grain and vignette', { skip }, () => {
  // Position matters here, so the JavaScript side is an image just below the native threshold
  const params = photoParams('RGB', { grain: { amount: 60, size: 2, mono: false, vignette: -60, halation: 0 }, pixelScale: 0.7 });
  const width = 64, js = { data: new Uint8ClampedArray(width * 63 * 4) }, native = { data: new Uint8ClampedArray(width * 64 * 4) };
  const flat = (height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(140) });
  const noVignette = { ...params, grain: { ...params.grain, vignette: 0 } }; // it depends on the height
  TintaRaster.gradeImageData(flat(63), js, noVignette);
  TintaRaster.gradeImageData(flat(64), native, noVignette);
  assert.ok(js.data.every((v, i) => Math.abs(v - native.data[i]) <= 1));
  assert.ok(new Set(js.data).size > 20);
  TintaRaster.gradeImageData(flat(64), native, params);
  assert.ok(native.data[0] < 100 && native.data[(32 * width + 32) * 4 + 3] === 140);
});
