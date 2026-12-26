import test from 'node:test';
import assert from 'node:assert/strict';
import * as ai from './support/illustrator.mjs';
import { TintaMath, vectorPayload, photoParams } from './support/grade-params.mjs';
import { createRequire } from 'node:module';

const TintaRaster = createRequire(import.meta.url)('../client/js/raster-engine.js');
const { CMYKColor, RGBColor, GrayColor, SpotColor, values } = ai;

const darker = { master: [{ x: 0, y: 0 }, { x: 0.5, y: 0.7 }, { x: 1, y: 1 }] };
const near = (actual, expected, tolerance, message) =>
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= tolerance, `${message ?? ''} ${actual} should be ${expected}`));

function applyTo(color, payload, mode = 'CMYK') {
  const item = ai.path(color);
  const host = ai.openHost({ mode, selection: [item] });
  host.call('scanSelection');
  const result = host.call('applyLUT', payload);
  assert.equal(result.ok, true, result.error);
  return item.fillColor;
}

test('host source keeps conditionals inside conditionals in parentheses', () => {
  // ExtendScript reads a ? b : c ? d : e as (a ? b : c) ? d : e
  const code = ai.hostSource
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/([(,=:]\s*)\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[gimsuy]*/g, '$1""');
  const open = [false];
  let line = 1;
  for (const ch of code) {
    if (ch === '\n') line++;
    else if ('([{'.includes(ch)) open.push(false);
    else if (')]}'.includes(ch)) open.pop();
    else if (ch === ';' || ch === ',') open[open.length - 1] = false;
    else if (ch === '?') {
      assert.equal(open.at(-1), false, `nested conditional without parentheses on line ${line} of host/index.jsx`);
      open[open.length - 1] = true;
    }
  }
});

test('identity curves leave every color exactly as it is', () => {
  for (const mode of ['CMYK', 'RGB']) {
    for (const color of [new CMYKColor(33.33, 0.04, 0.02, 12.5), new RGBColor(0.1, 77.7, 254.9), new GrayColor(0.03)]) {
      assert.deepEqual(values(applyTo(color, vectorPayload(mode))), values(color));
    }
  }
});

test('a trace of ink stays a trace of ink', () => {
  // 0.05% used to come out as 50%: its curve value was mistaken for one on another scale
  const graded = values(applyTo(new CMYKColor(0.05, 0.02, 60, 0.09), vectorPayload('CMYK', { curves: darker })));
  assert.ok(graded[0] < 1 && graded[1] < 1 && graded[3] < 1, graded.join());
  assert.ok(graded[2] > 70);
});

test('effects that push a channel below zero are clamped, not refused', () => {
  const graded = values(applyTo(new RGBColor(250, 10, 5), vectorPayload('RGB', { fineTune: { saturation: 100 } }), 'RGB'));
  assert.deepEqual(graded.slice(1), [0, 0]);
});

test('5% steps come out as whole steps for every ink value', () => {
  const payload = vectorPayload('CMYK', { curves: darker, step5: true });
  for (let ink = 0.7; ink < 100; ink += 3.1) {
    for (const v of values(applyTo(new CMYKColor(ink, 100 - ink, ink, 0), payload))) {
      assert.ok(Math.abs(v / 5 - Math.round(v / 5)) < 1e-6, `${v}% is not a 5% step`);
    }
  }
});

test('gray objects get lighter when RGB curves lift the midtones', () => {
  const lift = { curves: TintaMath.PRESETS.liftMidtones.curves('RGB') };
  assert.ok(applyTo(new GrayColor(50), vectorPayload('RGB', lift), 'RGB').gray < 45); // gray counts ink
});

test('a gradient map colors gray objects', () => {
  const gradientMap = { enabled: true, mix: 100, c0: [20, 30, 60], c1: [200, 90, 100], c2: [245, 230, 200] };
  near(values(applyTo(new GrayColor(50), vectorPayload('RGB', { gradientMap }), 'RGB')), [200, 90, 100], 1);
  assert.equal(applyTo(new GrayColor(50), vectorPayload('CMYK', { gradientMap })).typename, 'CMYKColor');
});

test('a small effect keeps the ink build of a CMYK color', () => {
  // A neutral CMY build used to turn into plain K at the first step of a slider
  near(values(applyTo(new CMYKColor(50, 40, 40, 10), vectorPayload('CMYK', { fineTune: { temp: 2 } }))), [50, 40, 40, 10], 1.5);
  near(values(applyTo(new CMYKColor(60, 40, 40, 100), vectorPayload('CMYK', { fineTune: { temp: 2 } }))), [60, 40, 40, 100], 0.01);
});

test('luminosity mode applies the composite curve without a hue shift', () => {
  const payload = vectorPayload('RGB', { curves: { master: [{ x: 0, y: 0 }, { x: 0.5, y: 0.6 }, { x: 1, y: 1 }] }, fineTune: { luminosityOnly: true } });
  const [r, g, b] = values(applyTo(new RGBColor(120, 80, 60), payload, 'RGB'));
  near([r - g, g - b], [40, 20], 0.01);
  assert.ok(r > 125);
});

test('vectors and photos give the same color for the same settings', () => {
  const effects = {
    curves: { curves: TintaMath.PRESETS.portra400.curves('RGB') },
    levels: { levels: { blackIn: 5, gamma: 1.3, whiteIn: 4, shadows: 20, highlights: -10 } },
    tune: { fineTune: { temp: 30, tint: -10, vibrance: 40, saturation: 10 } },
    luminosity: { curves: TintaMath.PRESETS.sCurve.curves('RGB'), fineTune: { luminosityOnly: true } },
    hue: { hueShift: 60, bwEnabled: false, fineTune: { temp: 20 } },
    selective: { selectiveColor: { active: true, ranges: { reds: { c: 30, m: -10, y: 0, k: 5 }, neutrals: { c: 5, m: 0, y: 8, k: 0 } } } },
    gradient: { gradientMap: { enabled: true, mix: 70, reverse: true, c0: [22, 34, 56], c1: [200, 90, 106], c2: [245, 230, 200] }, softProofCmyk: true },
    blackWhite: { bwEnabled: true, fineTune: { temp: 40 } },
  };
  const samples = [[200, 60, 40], [40, 90, 160], [128, 128, 128], [240, 230, 210], [10, 14, 30], [90, 180, 70]];
  for (const [name, e] of Object.entries(effects)) {
    const photo = photoParams('RGB', { ...e, ...e.fineTune, bw: { enabled: !!e.bwEnabled } });
    for (const sample of samples) {
      const dst = { data: new Uint8ClampedArray(4) };
      TintaRaster.gradeImageData({ width: 1, height: 1, data: new Uint8ClampedArray([...sample, 255]) }, dst, photo);
      near(values(applyTo(new RGBColor(...sample), vectorPayload('RGB', e), 'RGB')), [...dst.data.slice(0, 3)], 1.5, name);
    }
  }
});

test('total ink limit moves neutral ink to black and holds the limit', () => {
  const color = applyTo(new CMYKColor(90, 80, 80, 60), vectorPayload('CMYK', { til: 240, maxK: 90, autoClampTil: true }));
  const [c, m, y, k] = values(color);
  assert.ok(c + m + y + k <= 240.01 && k === 90, values(color).join());
});

test('a new selection of the same kind changes the signature', () => {
  const a = ai.path(new CMYKColor(10, 0, 0, 0));
  const b = ai.path(new CMYKColor(10, 0, 0, 0));
  const host = ai.openHost({ selection: [a] });
  const first = host.call('getSelectionSignature');
  assert.equal(host.call('getSelectionSignature'), first);
  host.doc.selection = [b];
  assert.notEqual(host.call('getSelectionSignature'), first);
  host.doc.selection = [a];
  a.fillColor = new CMYKColor(20, 0, 0, 0);
  assert.notEqual(host.call('getSelectionSignature'), first);
});

test('scanning again during a preview keeps the originals', () => {
  const item = ai.path(new CMYKColor(40, 20, 10, 0), new CMYKColor(0, 50, 0, 0));
  const host = ai.openHost({ selection: [item] });
  const original = [values(item.fillColor), values(item.strokeColor)];
  const payload = vectorPayload('CMYK', { curves: darker });
  host.call('scanSelection');
  host.call('applyLUT', payload);
  const once = values(item.fillColor);
  assert.notDeepEqual(once, original[0]);

  host.call('scanSelection');
  host.call('applyLUT', payload);
  assert.deepEqual(values(item.fillColor), once, 'the curve must not be applied on top of itself');

  host.reload(); // the panel was closed and opened again
  host.call('scanSelection');
  host.call('restoreOriginal');
  assert.deepEqual([values(item.fillColor), values(item.strokeColor)], original);
});

test('objects that leave the selection during a preview are still restored', () => {
  const a = ai.path(new CMYKColor(40, 20, 10, 0));
  const b = ai.path(new CMYKColor(5, 5, 5, 0));
  const host = ai.openHost({ selection: [a] });
  host.call('scanSelection');
  host.call('applyLUT', vectorPayload('CMYK', { curves: darker }));
  host.doc.selection = [b];
  host.call('scanSelection');
  host.call('restoreOriginal');
  assert.deepEqual(values(a.fillColor), [40, 20, 10, 0]);
});

test('a color changed by hand after the preview becomes the new original', () => {
  const item = ai.path(new CMYKColor(40, 20, 10, 0));
  const host = ai.openHost({ selection: [item] });
  host.call('scanSelection');
  host.call('applyLUT', vectorPayload('CMYK', { curves: darker }));
  item.fillColor = new CMYKColor(0, 90, 0, 0);
  host.call('scanSelection');
  host.call('restoreOriginal');
  assert.deepEqual(values(item.fillColor), [0, 90, 0, 0]);
});

test('commit makes the graded colors the originals', () => {
  const item = ai.path(new CMYKColor(40, 20, 10, 0));
  const host = ai.openHost({ selection: [item] });
  host.call('scanSelection');
  host.call('applyLUT', vectorPayload('CMYK', { curves: darker }));
  const graded = values(item.fillColor);
  assert.equal(host.call('commit').counts.fill, 1);
  host.call('restoreOriginal');
  assert.deepEqual(values(item.fillColor), graded);
});

test('a text with several colors keeps them', () => {
  const colors = [new CMYKColor(100, 0, 0, 0), new CMYKColor(0, 100, 0, 0), new CMYKColor(0, 0, 60, 0)];
  const frame = ai.text(colors);
  const host = ai.openHost({ selection: [frame] });
  const fills = () => frame.textRange.characters.map((c) => values(c.characterAttributes.fillColor));
  const scan = host.call('scanSelection');
  assert.deepEqual([scan.counts.text, scan.counts.fill, scan.totalTargets], [1, 1, 3]);
  host.call('applyLUT', vectorPayload('CMYK', { curves: darker }));
  assert.ok(fills()[2][2] > 65);
  assert.deepEqual(fills().slice(0, 2), [[100, 0, 0, 0], [0, 100, 0, 0]]);
  host.call('restoreOriginal');
  assert.deepEqual(fills(), colors.map(values));

  const plain = ai.text(Array(50).fill(new CMYKColor(0, 0, 60, 0)));
  assert.equal(ai.openHost({ selection: [plain] }).call('scanSelection').totalTargets, 1);
});

test('one word in another color inside a long text keeps its color', () => {
  const fills = Array(500).fill(new CMYKColor(0, 0, 60, 0));
  fills[301] = fills[302] = new CMYKColor(0, 100, 0, 0);
  const frame = ai.text(fills);
  const host = ai.openHost({ selection: [frame] });
  assert.equal(host.call('scanSelection').counts.fill, 1);
  assert.equal(host.call('applyLUT', vectorPayload('CMYK', { curves: darker })).applied, 500);
  const at = (i) => values(frame.textRange.characters[i].characterAttributes.fillColor);
  assert.deepEqual([at(301), at(302)], [[0, 100, 0, 0], [0, 100, 0, 0]]);
  assert.ok(at(300)[2] > 65 && at(499)[2] > 65);
  host.call('restoreOriginal');
  assert.deepEqual(at(300), [0, 0, 60, 0]);
});

test('objects a grade does not change are not written', () => {
  const white = ai.path(new CMYKColor(0, 0, 0, 0));
  const cyan = ai.path(new CMYKColor(40, 0, 0, 0));
  const outline = ai.path(null, new CMYKColor(0, 40, 0, 0));
  const host = ai.openHost({ selection: [white, ai.group(cyan, outline)] });
  host.call('scanSelection');
  const result = host.call('applyLUT', vectorPayload('CMYK', { curves: darker, targets: { stroke: false } }));
  assert.equal(result.applied, 2);
  assert.deepEqual([white.writes, cyan.writes, outline.writes], [0, 1, 0]);
});

test('deleted objects are reported as a stale selection', () => {
  const item = ai.path(new CMYKColor(40, 0, 0, 0));
  const host = ai.openHost({ selection: [item] });
  host.call('scanSelection');
  item.isDeleted = true;
  assert.equal(host.call('applyLUT', vectorPayload('CMYK', { curves: darker })).stale, true);
});

test('spot colors: tint, protect, process, registration and global swatches', () => {
  const pantone = { name: 'PANTONE 186 C', colorType: ai.ColorModel.SPOT, color: new ai.LabColor(42, 65, 38) };
  const brand = { name: 'Brand Blue', colorType: ai.ColorModel.PROCESS, color: new CMYKColor(100, 60, 0, 0) };
  const registration = { name: '[Registration]', colorType: ai.ColorModel.REGISTRATION, color: new CMYKColor(100, 100, 100, 100) };
  const spotMode = (mode) => vectorPayload('CMYK', { curves: darker, spotMode: mode });

  assert.ok(applyTo(new SpotColor(pantone, 50), spotMode('tint')).tint > 60);
  assert.equal(applyTo(new SpotColor(pantone, 50), spotMode('protect')).tint, 50);
  assert.equal(applyTo(new SpotColor(pantone, 50), spotMode('process')).typename, 'CMYKColor');
  assert.equal(applyTo(new SpotColor(registration, 50), spotMode('tint')).tint, 50);

  const selection = [new SpotColor(pantone), new SpotColor(brand, 50), new SpotColor(registration)].map((c) => ai.path(c));
  const scan = ai.openHost({ selection }).call('scanSelection');
  assert.deepEqual(scan.preflight.spotNames, ['PANTONE 186 C']); // a global process swatch prints on no plate of its own
  assert.equal(scan.counts.spot, 1);
  assert.equal(scan.maxInk, 100);
  assert.equal(scan.preflight.hasRegistration, true);
});

test('gradients are captured once, whatever their name is', () => {
  const g = ai.gradient('constructor', new CMYKColor(10, 0, 0, 0), new CMYKColor(0, 60, 0, 0));
  const host = ai.openHost({ selection: [ai.path(g), ai.path(g)] });
  const scan = host.call('scanSelection');
  assert.deepEqual([scan.counts.gradient, scan.totalTargets], [2, 2]);
  host.call('applyLUT', vectorPayload('CMYK', { curves: darker }));
  assert.ok(g.gradient.gradientStops[1].color.magenta > 65);
});

test('relinked photos keep their place, size, stretch and rotation', () => {
  const files = {
    '/photo.jpg': { width: 4000, height: 3000, ppi: 300 },
    '/tmp/tinta_prev_a_1.png': { width: 1200, height: 900, ppi: 72 },
    '/tmp/tinta_prev_a_2.png': { width: 1200, height: 900, ppi: 90 },
    '/photo_tinta.png': { width: 4000, height: 3000, ppi: 300 },
  };
  const cos = 0.25 * Math.cos(0.5), sin = 0.25 * Math.sin(0.5);
  for (const rule of ['keeps matrix', 'keeps bounds', 'resets matrix']) {
    for (const matrix of [[0.25, 0, 0, 0.25], [0.3, 0, 0, 0.2], [cos, sin, -sin, cos], [0.25, 0, 0, -0.25]]) {
      const photo = ai.placed(files, '/photo.jpg', matrix, [100, 500], rule);
      const host = ai.openHost({ selection: [photo], files });
      const { placedItems: [{ id, filePath }] } = host.call('scanSelection');
      assert.equal(filePath, '/photo.jpg');
      const before = [...photo.geometricBounds, photo.width, photo.height];
      const relink = (to) => {
        assert.equal(host.call('applyPlacedRelinks', JSON.stringify([{ id, filePath: to }])).relinked, 1);
        near([...photo.geometricBounds, photo.width, photo.height], before, 0.02, `${rule} ${matrix} ${to}`);
        const m = photo.matrix, scale = photo.boundingBox[2] / 960;
        near([m.mValueA, m.mValueB, m.mValueC, m.mValueD], matrix.map((v) => v / scale), 1e-3, `${rule} matrix`);
      };
      relink('/tmp/tinta_prev_a_1.png');
      relink('/tmp/tinta_prev_a_2.png');
      photo.position = before.slice(0, 2).map((v, i) => (before[i] += 7)); // moved during the preview
      before[2] += 7; before[3] += 7;
      relink('/photo_tinta.png');
    }
  }
});

test('photos never stay linked to a temporary preview after a commit', () => {
  const files = { '/photo.jpg': { width: 400, height: 300, ppi: 72 }, '/tmp/tinta_prev_a_1.png': { width: 400, height: 300, ppi: 72 } };
  const photo = ai.placed(files, '/photo.jpg', [1, 0, 0, 1], [0, 0], 'keeps matrix');
  const host = ai.openHost({ selection: [photo], files });
  const link = () => photo.file.fsName;
  const preview = (id) => host.call('applyPlacedRelinks', JSON.stringify([{ id, filePath: '/tmp/tinta_prev_a_1.png' }]));

  preview(host.call('scanSelection').placedItems[0].id);
  assert.equal(link(), '/tmp/tinta_prev_a_1.png');
  assert.equal(host.call('scanSelection').placedItems[0].filePath, '/photo.jpg', 'the preview must not become the original');
  assert.equal(host.call('commit').placedItems[0].filePath, '/photo.jpg');
  assert.equal(link(), '/photo.jpg');

  // The preview file is gone, for example because the panel was closed
  preview('p_0');
  delete files['/tmp/tinta_prev_a_1.png'];
  const scan = host.call('scanSelection');
  assert.deepEqual([scan.counts.missingLinks, scan.placedItems[0].filePath], [0, '/photo.jpg']);
});

test('saving a palette twice adds each swatch once', () => {
  const host = ai.openHost({ selection: [ai.path(new CMYKColor(10, 20, 30, 0)), ai.path(new GrayColor(40)), ai.path(new CMYKColor(10, 20, 30, 0))] });
  host.call('scanSelection');
  assert.equal(host.call('savePaletteToSwatches').added, 2);
  assert.equal(host.call('savePaletteToSwatches').added, 0);
  assert.deepEqual([host.doc.swatchGroups.length, host.doc.swatches.length], [1, 2]);
});

test('names with control characters still give valid JSON', () => {
  const host = ai.openHost({ name: 'a\u0003"\\\u2028ş.ai', selection: [] });
  assert.equal(host.call('scanSelection').docName, 'a\u0003"\\\u2028ş.ai');
  host.app.documents.length = 0;
  assert.equal(host.call('scanSelection').error, 'NO_DOCUMENT');
});
