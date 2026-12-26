import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TintaMath = require('../client/js/curve-math.js');
const TintaCodec = require('../client/js/acv-codec.js');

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

test('.acv bytes follow the Photoshop layout', () => {
  const bytes = TintaCodec.encodeACV('RGB', { master: [{ x: 0, y: 0.2 }, { x: 1, y: 1 }] });
  assert.deepEqual([...bytes.slice(0, 14)], [0, 4, 0, 5, 0, 2, 0, 51, 0, 0, 0, 255, 0, 255]);
  assert.equal(bytes.length, 4 + 5 * 10);
});

test('.acv export stays inside the limits Photoshop accepts', () => {
  const master = [];
  for (let i = 0; i <= 60; i++) master.push({ x: i / 60, y: (i / 60) ** 2 });
  master.push({ x: 0.5001, y: 0.25 }); // rounds to the same input as an earlier point
  const back = TintaCodec.decodeACV(TintaCodec.encodeACV('RGB', { master }), 'RGB').curves.master;
  assert.equal(back.length, 19);
  assert.ok(back.every((p, i) => i === 0 || p.x > back[i - 1].x));
  const curve = TintaMath.createEvaluator(back, 'smooth');
  for (let x = 0; x <= 1; x += 0.01) assert.ok(Math.abs(curve(x) - x * x) < 0.01, `at ${x}`);
});

test('a damaged .acv file is refused instead of loading in part', () => {
  const bytes = TintaCodec.encodeACV('CMYK', TintaMath.PRESETS.sCurve.curves('CMYK'));
  for (let size = 0; size < bytes.length; size++) {
    assert.throws(() => TintaCodec.decodeACV(bytes.slice(0, size), 'CMYK'), /ACV/, `${size} bytes`);
  }
});

test('channels missing from a file do not share their points', () => {
  const acv = Uint8Array.from([0, 4, 0, 1, 0, 2, 0, 0, 0, 0, 0, 255, 0, 255]);
  for (const { curves } of [TintaCodec.decodeACV(acv, 'RGB'), TintaCodec.decodeJSON('{"colorMode":"RGB","curves":{}}')]) {
    curves.r[1].y = 0.5; // what the curve editor does while a point is dragged
    assert.equal(curves.g[1].y, 1);
    assert.equal(curves.b[1].y, 1);
  }
});

test('.tinta.json import checks what it reads', () => {
  const decode = (value) => TintaCodec.decodeJSON(typeof value === 'string' ? value : JSON.stringify(value));
  assert.throws(() => decode({ curves: { master: 'x' } }));
  assert.throws(() => decode({ curves: { master: [{ x: 'a', y: 0 }, { x: 1, y: 1 }] } }));
  assert.throws(() => decode({ format: 'something-else', curves: {} }));
  assert.throws(() => decode({ version: 2, curves: {} }), /newer version/);
  const { curves } = decode('\uFEFF{"colorMode":"CMYK","curves":{"c":[{"x":1,"y":4},{"x":0,"y":0.1}],"other":[]}}');
  assert.deepEqual(curves.c, [{ x: 0, y: 0.1 }, { x: 1, y: 1 }]);
  assert.deepEqual(Object.keys(curves), ['master', 'c', 'm', 'y', 'k']);
});
