/**
 * Tinta - Curve File Codec
 * Supports:
 *  1) Native .tinta.json (full fidelity, lossless metadata + interpolation mode)
 *  2) Adobe Photoshop .acv (version 4 binary format, big-endian) import & export
 */
(function (root, factory) {
  var api = factory();
  if (typeof window !== 'undefined') {
    window.TintaCodec = api;
  } else if (root) {
    root.TintaCodec = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  /**
   * Serialize Tinta state to pretty JSON string (.tinta.json)
   */
  function encodeJSON(state) {
    var payload = {
      format: 'tinta-curve',
      version: 1,
      colorMode: state.colorMode,
      interpolation: state.interpolation,
      curves: state.curves
    };
    return JSON.stringify(payload, null, 2);
  }

  /**
   * Parse .tinta.json text into normalized state payload
   */
  function decodeJSON(text) {
    var data = JSON.parse(text);
    if (!data || !data.curves || typeof data.curves !== 'object') {
      throw new Error('Invalid Tinta curve file.');
    }
    var mode = data.colorMode === 'RGB' ? 'RGB' : 'CMYK';
    var interpolation = data.interpolation === 'linear' ? 'linear' : 'smooth';
    return {
      colorMode: mode,
      interpolation: interpolation,
      curves: data.curves
    };
  }

  /**
   * Encode curves into Adobe Photoshop .acv (version 4) binary Uint8Array.
   * Photoshop .acv format (big-endian int16):
   *   int16 version = 4
   *   int16 curveCount = 5 (Composite, Ch1, Ch2, Ch3, Ch4/Alpha)
   *   For each curve:
   *     int16 pointCount
   *     For each point:
   *       int16 output (y, 0..255)
   *       int16 input  (x, 0..255)
   */
  function encodeACV(colorMode, curves) {
    var defaultPts = [
      { x: 0, y: 0 },
      { x: 1, y: 1 }
    ];
    var ordered =
      colorMode === 'RGB'
        ? [
            curves.master || defaultPts,
            curves.r || defaultPts,
            curves.g || defaultPts,
            curves.b || defaultPts,
            defaultPts
          ]
        : [
            curves.master || defaultPts,
            curves.c || defaultPts,
            curves.m || defaultPts,
            curves.y || defaultPts,
            curves.k || defaultPts
          ];

    // Calculate total bytes: header (4 bytes) + each curve (2 + 4 * pts.length)
    var totalBytes = 4;
    for (var i = 0; i < ordered.length; i++) {
      totalBytes += 2 + ordered[i].length * 4;
    }

    var buffer = new ArrayBuffer(totalBytes);
    var view = new DataView(buffer);
    var offset = 0;

    view.setInt16(offset, 4, false); // version 4
    offset += 2;
    view.setInt16(offset, ordered.length, false); // 5 curves
    offset += 2;

    for (var c = 0; c < ordered.length; c++) {
      var pts = ordered[c];
      view.setInt16(offset, pts.length, false);
      offset += 2;
      for (var p = 0; p < pts.length; p++) {
        var outVal = Math.round(clamp(pts[p].y, 0, 1) * 255);
        var inVal = Math.round(clamp(pts[p].x, 0, 1) * 255);
        view.setInt16(offset, outVal, false);
        offset += 2;
        view.setInt16(offset, inVal, false);
        offset += 2;
      }
    }

    return new Uint8Array(buffer);
  }

  /**
   * Decode Adobe Photoshop .acv (version 1 or 4) ArrayBuffer/Uint8Array.
   * @param {ArrayBuffer|Uint8Array} input
   * @param {'CMYK'|'RGB'} targetMode
   */
  function decodeACV(input, targetMode) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.byteLength < 6) {
      throw new Error('ACV file is too short.');
    }

    var version = view.getInt16(0, false);
    if (version !== 4 && version !== 1) {
      throw new Error('Unsupported ACV version: ' + version);
    }

    var curveCount = view.getInt16(2, false);
    var offset = 4;
    var parsed = [];

    for (var c = 0; c < curveCount; c++) {
      if (offset + 2 > bytes.byteLength) break;
      var ptCount = view.getInt16(offset, false);
      offset += 2;
      var pts = [];
      for (var p = 0; p < ptCount; p++) {
        if (offset + 4 > bytes.byteLength) break;
        var outVal = view.getInt16(offset, false);
        var inVal = view.getInt16(offset + 2, false);
        offset += 4;
        pts.push({
          x: clamp(inVal / 255, 0, 1),
          y: clamp(outVal / 255, 0, 1)
        });
      }
      pts.sort(function (a, b) {
        return a.x - b.x;
      });
      parsed.push(pts.length >= 2 ? pts : [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
    }

    var fallback = [
      { x: 0, y: 0 },
      { x: 1, y: 1 }
    ];
    var mode = targetMode === 'RGB' ? 'RGB' : 'CMYK';

    if (mode === 'RGB') {
      return {
        colorMode: 'RGB',
        interpolation: 'smooth',
        curves: {
          master: parsed[0] || fallback,
          r: parsed[1] || fallback,
          g: parsed[2] || fallback,
          b: parsed[3] || fallback
        }
      };
    }

    return {
      colorMode: 'CMYK',
      interpolation: 'smooth',
      curves: {
        master: parsed[0] || fallback,
        c: parsed[1] || fallback,
        m: parsed[2] || fallback,
        y: parsed[3] || fallback,
        k: parsed[4] || fallback
      }
    };
  }

  return {
    encodeJSON: encodeJSON,
    decodeJSON: decodeJSON,
    encodeACV: encodeACV,
    decodeACV: decodeACV
  };
});
