// A stand-in for the parts of Illustrator's ExtendScript document model that host/index.jsx uses.
// Colors are copied on assignment and checked for range, as Illustrator does; photos follow one of
// three rules when their file changes, because the documentation does not say which one applies.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const hostPath = new URL('../../host/index.jsx', import.meta.url);
export const hostSource = readFileSync(hostPath, 'utf8');

const RANGES = {
  CMYKColor: { cyan: 100, magenta: 100, yellow: 100, black: 100 },
  RGBColor: { red: 255, green: 255, blue: 255 },
  GrayColor: { gray: 100 },
};

function makeColorClass(typename) {
  return class {
    constructor(...values) {
      Object.defineProperty(this, 'typename', { value: typename, enumerable: false });
      Object.keys(RANGES[typename]).forEach((name, i) => {
        let value = 0;
        Object.defineProperty(this, name, {
          enumerable: true,
          get: () => value,
          set: (v) => {
            if (!(v >= 0 && v <= RANGES[typename][name])) throw new Error(`illegal argument: ${name} = ${v}`);
            value = v;
          },
        });
        this[name] = values[i] ?? 0;
      });
    }
  };
}

export const CMYKColor = makeColorClass('CMYKColor');
export const RGBColor = makeColorClass('RGBColor');
export const GrayColor = makeColorClass('GrayColor');
export class SpotColor {
  constructor(spot, tint = 100) {
    this.typename = 'SpotColor';
    this.spot = spot;
    this.tint = tint;
  }
}
export class LabColor {
  constructor(l, a, b) {
    Object.assign(this, { typename: 'LabColor', l, a, b });
  }
}
export const noColor = { typename: 'NoColor' };
export const ColorModel = { PROCESS: 'process', SPOT: 'spot', REGISTRATION: 'registration' };

function copyColor(color) {
  if (color.typename === 'SpotColor') return new SpotColor(color.spot, color.tint);
  const Class = { CMYKColor, RGBColor, GrayColor }[color.typename];
  return Class ? new Class(...Object.keys(RANGES[color.typename]).map((name) => color[name])) : color;
}

export const values = (color) =>
  color.typename === 'SpotColor' ? [color.tint] : Object.keys(RANGES[color.typename]).map((name) => Math.round(color[name] * 100) / 100);

let nextId = 1;

/** An object with color properties that counts writes and refuses them once deleted. */
function colored(object, colors) {
  object.writes = 0;
  for (const [name, initial] of Object.entries(colors)) {
    let color = initial && copyColor(initial);
    Object.defineProperty(object, name, {
      enumerable: true,
      get: () => (object.isDeleted ? undefined : color),
      set: (v) => {
        if (object.isDeleted) throw new Error('the object is not valid');
        color = copyColor(v);
        object.writes++;
      },
    });
  }
  return object;
}

export function path(fill, stroke, extra = {}) {
  return colored(
    { typename: 'PathItem', uuid: `u${nextId++}`, filled: !!fill, stroked: !!stroke, strokeWidth: 1, geometricBounds: [0, 10, 10, 0], ...extra },
    { fillColor: fill ?? noColor, strokeColor: stroke ?? noColor },
  );
}

export const group = (...items) => ({ typename: 'GroupItem', uuid: `u${nextId++}`, pageItems: items, geometricBounds: [0, 10, 10, 0] });

export const gradient = (name, ...stops) => ({
  typename: 'GradientColor',
  gradient: { name, gradientStops: stops.map((color) => colored({}, { color })) },
});

/** A text with one fill per character. The range reports the first one and sets all of them. */
export function text(fills, size = 24) {
  const characters = fills.map((fill) => ({ characterAttributes: colored({ size }, { fillColor: fill, strokeColor: noColor }) }));
  const range = { characters, characterAttributes: { size } };
  for (const name of ['fillColor', 'strokeColor']) {
    Object.defineProperty(range.characterAttributes, name, {
      get: () => characters[0].characterAttributes[name],
      set: (v) => characters.forEach((c) => { c.characterAttributes[name] = v; }),
    });
  }
  return { typename: 'TextFrame', uuid: `u${nextId++}`, textRange: range, geometricBounds: [0, 10, 10, 0] };
}

/** A linked photo. `files` maps paths to { width, height, ppi }. */
export function placed(files, filePath, [a, b, c, d], [left, top], onRelink) {
  let current = filePath;
  let m = { a, b, c, d };
  let pos = [left, top];
  let known;
  const natural = () => {
    const f = known = files[current] ?? known; // a broken link still shows its last picture
    return [(f.width * 72) / f.ppi, (f.height * 72) / f.ppi];
  };
  const extent = () => {
    const [w, h] = natural();
    return [Math.abs(m.a) * w + Math.abs(m.c) * h, Math.abs(m.b) * w + Math.abs(m.d) * h];
  };
  const multiply = (s) => {
    const [w0, h0] = extent();
    m = { a: s.mValueA * m.a + s.mValueC * m.b, b: s.mValueB * m.a + s.mValueD * m.b, c: s.mValueA * m.c + s.mValueC * m.d, d: s.mValueB * m.c + s.mValueD * m.d };
    const [w1, h1] = extent();
    pos = [pos[0] + (w0 - w1) / 2, pos[1] - (h0 - h1) / 2];
  };
  const item = {
    typename: 'PlacedItem', uuid: `u${nextId++}`, relinks: 0,
    get file() {
      if (!files[current]) throw new Error('there is no file associated with this item');
      return { fsName: current, name: current.split('/').pop(), displayName: current.split('/').pop(), exists: true };
    },
    set file(f) {
      const [w0, h0] = extent();
      const [n0, k0] = natural();
      current = f.fsName;
      item.relinks++;
      const [n1, k1] = natural();
      if (onRelink === 'keeps bounds') m = { a: (m.a * n0) / n1, b: (m.b * n0) / n1, c: (m.c * k0) / k1, d: (m.d * k0) / k1 };
      if (onRelink === 'resets matrix') m = { a: 1, b: 0, c: 0, d: 1 };
      const [w1, h1] = extent();
      pos = [pos[0] + (w0 - w1) / 2, pos[1] - (h0 - h1) / 2];
    },
    get matrix() { return { mValueA: m.a, mValueB: m.b, mValueC: m.c, mValueD: m.d, mValueTX: 0, mValueTY: 0 }; },
    get boundingBox() { const [w, h] = natural(); return [0, h, w, 0]; },
    get width() { return extent()[0]; },
    get height() { return extent()[1]; },
    get position() { return [...pos]; },
    set position(p) { pos = [...p]; },
    get geometricBounds() { const [w, h] = extent(); return [pos[0], pos[1], pos[0] + w, pos[1] - h]; },
    transform: multiply,
    resize: (x, y) => multiply({ mValueA: x / 100, mValueB: 0, mValueC: 0, mValueD: y / 100 }),
  };
  return item;
}

/** Load host/index.jsx next to a document with this selection. */
export function openHost({ mode = 'CMYK', selection = [], files = {}, name = 'design.ai' } = {}) {
  const doc = {
    name, documentColorSpace: mode, selection, swatches: [], swatchGroups: [],
  };
  doc.swatches.add = () => { const s = { name: '' }; doc.swatches.push(s); return s; };
  doc.swatchGroups.add = () => { const g = { name: '', members: [], addSwatch: (s) => g.members.push(s) }; doc.swatchGroups.push(g); return g; };
  const app = {
    documents: [doc], activeDocument: doc, redraws: 0, userInteractionLevel: 'show', commands: [],
    redraw() { app.redraws++; },
    executeMenuCommand(command) { app.commands.push(command); },
    getIdentityMatrix: () => ({ mValueA: 1, mValueB: 0, mValueC: 0, mValueD: 1, mValueTX: 0, mValueTY: 0 }),
    convertSampleColor: () => (doc.documentColorSpace === 'RGB' ? [200, 40, 60] : [10, 90, 80, 0]),
  };
  const $ = {};
  $.global = $;
  const context = vm.createContext({
    $, app, CMYKColor, RGBColor, GrayColor, SpotColor, ColorModel,
    DocumentColorSpace: { RGB: 'RGB', CMYK: 'CMYK' },
    UserInteractionLevel: { DONTDISPLAYALERTS: 'hide' },
    Transformation: { CENTER: 'center' },
    ImageColorSpace: { LAB: 'lab', RGB: 'rgb', CMYK: 'cmyk' },
    ColorConvertPurpose: { defaultpurpose: 'default' },
    File: function (p) { this.fsName = p; this.name = this.displayName = p.split('/').pop(); this.exists = !!files[p]; },
  });
  vm.runInContext('delete globalThis.JSON', context); // ExtendScript has no JSON object
  const reload = () => vm.runInContext(hostSource, context);
  reload();
  const call = (fn, ...args) => {
    context.args = args;
    const raw = vm.runInContext(`TintaHost.${fn}.apply(null, args)`, context);
    return fn === 'getSelectionSignature' ? raw : JSON.parse(raw);
  };
  return { doc, app, files, call, reload };
}
