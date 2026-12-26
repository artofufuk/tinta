// Builds what the panels send, the way client/js/app.js does
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const TintaMath = require('../../client/js/curve-math.js');

const pack = (lut) => lut.map((v) => Math.round(v * 1000));

/** Payload of TintaHost.applyLUT */
export function vectorPayload(mode, { curves, step5 = false, levels = null, targets, ...prepress } = {}) {
  const set = { ...TintaMath.createDefaultCurves(mode), ...curves };
  const luts = TintaMath.buildChannelLUTs(mode, set, 'smooth', step5, levels);
  return JSON.stringify({
    mode,
    targets: { fill: true, stroke: true, gradient: true, text: true, photo: true, ...targets },
    luts: Object.fromEntries(Object.entries(luts).map(([id, lut]) => [id, pack(lut)])),
    masterLut: pack(TintaMath.applyToneModifiersToLUT(TintaMath.buildLUT(set.master, 'smooth', step5), levels, mode === 'CMYK')),
    prepress: { til: 400, maxK: 100, autoClampTil: false, spotMode: 'tint', protectPureK: true, protectWhite: true, ...prepress },
  });
}

/** Parameters of TintaRaster */
export const photoParams = (mode, extra = {}) => ({
  colorMode: mode, curves: { ...TintaMath.createDefaultCurves(mode), ...extra.curves }, interpolation: 'smooth',
  til: 400, autoClampTil: false, ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'curves')),
});
