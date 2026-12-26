import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { photoFile, ramp } from './support/browser.mjs';
import { decodePNG } from './support/png.mjs';
import { photoParams } from './support/grade-params.mjs';

const require = createRequire(import.meta.url);
const TintaMath = require('../client/js/curve-math.js');
const TintaRaster = require('../client/js/raster-engine.js');

const warm = photoParams('RGB', { temp: 40 });

function photoFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinta-test-'));
  t.after(() => {
    TintaRaster.disposeAll();
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true });
  });
  return (name, ...size) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, photoFile(...size));
    return file;
  };
}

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

test('preview and commit write PNG files at the print size of the photo', async (t) => {
  const file = photoFolder(t)('Fotoğraf 1.png', 2400, 90, 11811);
  await TintaRaster.load(file);
  const preview = decodePNG(fs.readFileSync(TintaRaster.renderPreview(file, warm)));
  assert.deepEqual([preview.width, preview.height, preview.channels, preview.pixelsPerMeter], [1200, 45, 3, 5906]);

  const output = TintaRaster.renderFullResCommit(file, warm);
  assert.equal(path.basename(output), 'Fotoğraf 1_tinta.png');
  const photo = decodePNG(fs.readFileSync(output));
  assert.deepEqual([photo.width, photo.height, photo.pixelsPerMeter], [2400, 90, 11811]);
  const expected = { data: new Uint8ClampedArray(2400 * 90 * 4) };
  TintaRaster.gradeImageData({ width: 2400, height: 90, data: ramp(2400, 90) }, expected, warm);
  assert.deepEqual(photo.pixels, expected.data);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['Fotoğraf 1.png', 'Fotoğraf 1_tinta.png']);
});

test('a commit never replaces a file another object may link to', async (t) => {
  const add = photoFolder(t);
  const file = add('a.png', 40, 30);
  await TintaRaster.load(file);
  const commit = (temp) => path.basename(TintaRaster.renderFullResCommit(file, photoParams('RGB', { temp })));
  assert.equal(commit(20), 'a_tinta.png');
  assert.equal(commit(20), 'a_tinta.png', 'the same photo placed twice shares one file');
  assert.equal(commit(50), 'a_tinta_2.png');

  const again = path.join(path.dirname(file), 'a_tinta_2.png');
  await TintaRaster.load(again);
  assert.equal(path.basename(TintaRaster.renderFullResCommit(again, warm)), 'a_tinta_3.png');
});

test('neutral settings give back the photo itself', async (t) => {
  const file = photoFolder(t)('a.png', 40, 30);
  await TintaRaster.load(file);
  for (const mode of ['RGB', 'CMYK']) {
    const neutral = photoParams(mode, { til: 300, autoClampTil: true, gradientMap: { enabled: true, mix: 0, c0: [0, 0, 0], c1: [1, 1, 1], c2: [2, 2, 2] } });
    assert.equal(TintaRaster.renderPreview(file, neutral), file);
    assert.equal(TintaRaster.renderFullResCommit(file, neutral), file);
  }
  assert.notEqual(TintaRaster.renderPreview(file, photoParams('RGB', { step5: true })), file);
});

test('only the two newest previews stay on disk, each under its own name', async (t) => {
  const file = photoFolder(t)('a.png', 40, 30);
  await TintaRaster.load(file);
  const previews = [1, 2, 3, 4].map((temp) => TintaRaster.renderPreview(file, photoParams('RGB', { temp })));
  assert.equal(new Set(previews).size, 4);
  assert.deepEqual(previews.map((p) => fs.existsSync(p)), [false, false, true, true]);
  TintaRaster.cleanupTemps(file);
  assert.ok(!previews.some((p) => fs.existsSync(p)));
});

test('every selected photo can be graded, and older photos leave the cache', async (t) => {
  const add = photoFolder(t);
  const files = Array.from({ length: 9 }, (_, i) => add(`p${i}.png`, 40, 30));
  await Promise.all(files.map(TintaRaster.load));
  const previews = files.map((f) => TintaRaster.renderPreview(f, warm));
  assert.ok(previews.every((p) => p && fs.existsSync(p)));
  await TintaRaster.load(add('next.png', 40, 30));
  assert.equal(files.filter((f) => TintaRaster.renderPreview(f, warm)).length, 5);
});

test('a photo that cannot be saved gives null and keeps its preview', { skip: process.getuid?.() === 0 && 'root ignores folder permissions' }, async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = photoFolder(t)('a.png', 40, 30);
  await TintaRaster.load(file);
  const preview = TintaRaster.renderPreview(file, warm);
  fs.chmodSync(path.dirname(file), 0o555);
  assert.equal(TintaRaster.renderFullResCommit(file, warm), null);
  assert.ok(fs.existsSync(preview));
});

test('a write error does not reach the panel', async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = photoFolder(t)('a.png', 40, 30);
  await TintaRaster.load(file);
  const preview = TintaRaster.renderPreview(file, warm);
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC'); });
  assert.equal(TintaRaster.renderPreview(file, warm), null);
  assert.equal(TintaRaster.renderFullResCommit(file, warm), null);
  assert.ok(fs.existsSync(preview));
  assert.equal(await TintaRaster.load('/missing/photo.jpg'), null);
});

test('print density is read from PNG, JFIF and Exif', () => {
  const ppi = (bytes) => Math.round(TintaRaster.readPixelsPerMeter(Buffer.from(bytes)) * 0.0254);
  const jfif = (unit, x) => [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, unit, x >> 8, x & 255, x >> 8, x & 255, 0, 0];
  const exif = (unit, value) => [
    0xff, 0xe1, 0, 58, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 2,
    0x01, 0x1a, 0, 5, 0, 0, 0, 1, 0, 0, 0, 38, 0x01, 0x28, 0, 3, 0, 0, 0, 1, 0, unit, 0, 0, 0, 0, 0, 0,
    0, 0, value >> 8, value & 255, 0, 0, 0, 1, 0, 0, 0, 0];
  assert.equal(ppi(photoFile(10, 10, 11811)), 300);
  assert.equal(ppi(photoFile(10, 10)), 0);
  assert.equal(ppi(jfif(1, 240)), 240);
  assert.equal(ppi(jfif(2, 118)), 300);
  assert.equal(ppi([0xff, 0xd8, ...exif(2, 350)]), 350);
  assert.equal(ppi([...jfif(0, 1), ...exif(3, 118)]), 300);
  for (let n = 4; n < 70; n++) ppi([0xff, 0xd8, ...exif(2, 350)].slice(0, n)); // cut off anywhere without an error
});

test('the native core is found from the file:// address CEP gives', () => {
  const source = fs.readFileSync(new URL('../client/js/raster-engine.js', import.meta.url), 'utf8');
  const find = (address, expected, version) => {
    const modules = {
      path: address.includes('C:') ? path.win32 : path.posix,
      fs: { existsSync: (p) => p === expected },
      child_process: { execFileSync: () => version },
    };
    const window = { __adobe_cep__: { getSystemPath: () => address }, cep_node: { require: (name) => modules[name] } };
    vm.runInNewContext(source, { window, console: { error() {} } });
    return window.TintaRaster.hasNativeCore();
  };
  const mac = 'file:///Users/m/Library/Application%20Support/Adobe/CEP/extensions/com.artofufuk.tinta';
  const macBin = '/Users/m/Library/Application Support/Adobe/CEP/extensions/com.artofufuk.tinta/bin/tinta-core';
  assert.equal(find(mac, macBin, 'tinta-core 1.0.0 protocol 2\n'), true);
  assert.equal(find(mac, macBin, 'tinta-core 1.0.0 (C++20)\n'), false, 'an older build speaks another protocol');
  assert.equal(find('file:///C:/Users/%C5%9Eule/com.artofufuk.tinta', 'C:\\Users\\Şule\\com.artofufuk.tinta\\bin\\tinta-core.exe', 'protocol 2'), true);
});
