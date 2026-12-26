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

  var CHANNELS = {
    RGB: ['master', 'r', 'g', 'b'],
    CMYK: ['master', 'c', 'm', 'y', 'k']
  };
  var ACV_CURVES = 5; // composite and four channels
  var ACV_MAX_POINTS = 19; // Photoshop refuses curves with more

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  // A new array every time: the curve editor moves points in place, so channels must not share one
  function identityPoints() {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 1 }
    ];
  }

  function byX(a, b) {
    return a.x - b.x;
  }

  /** Points of one channel from a file, sorted and in range; identity when they are missing. */
  function readPoints(raw) {
    if (raw === undefined || raw === null) return identityPoints();
    if (!Array.isArray(raw)) throw new Error('Invalid Tinta curve file.');
    var points = raw.map(function (p) {
      var x = p ? Number(p.x) : NaN;
      var y = p ? Number(p.y) : NaN;
      if (!isFinite(x) || !isFinite(y)) throw new Error('Invalid Tinta curve file.');
      return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    });
    return points.length >= 2 ? points.sort(byX) : identityPoints();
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
    var data = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    if (!data || !data.curves || typeof data.curves !== 'object' || (data.format && data.format !== 'tinta-curve')) {
      throw new Error('Invalid Tinta curve file.');
    }
    if (data.version > 1) {
      throw new Error('This curve file was saved by a newer version of Tinta.');
    }
    var mode = data.colorMode === 'RGB' ? 'RGB' : 'CMYK';
    var curves = {};
    CHANNELS[mode].forEach(function (id) {
      curves[id] = readPoints(data.curves[id]);
    });
    return {
      colorMode: mode,
      interpolation: data.interpolation === 'linear' ? 'linear' : 'smooth',
      curves: curves
    };
  }

  /**
   * Curve points as Photoshop stores them: whole values 0..255, one point per input value and
   * at most 19 points. Surplus points go in the order in which they change the curve least.
   */
  function toACVPoints(points) {
    var out = [];
    (points && points.length >= 2 ? points.slice().sort(byX) : identityPoints()).forEach(function (p) {
      var point = { input: Math.round(clamp(p.x, 0, 1) * 255), output: Math.round(clamp(p.y, 0, 1) * 255) };
      if (out.length > 0 && out[out.length - 1].input === point.input) out[out.length - 1] = point;
      else out.push(point);
    });
    if (out.length === 1) out = [{ input: 0, output: out[0].output }, { input: 255, output: out[0].output }];
    while (out.length > ACV_MAX_POINTS) {
      var least = 1;
      var leastChange = Infinity;
      for (var i = 1; i < out.length - 1; i++) {
        var a = out[i - 1], b = out[i + 1];
        var straight = a.output + (b.output - a.output) * (out[i].input - a.input) / (b.input - a.input);
        var change = Math.abs(out[i].output - straight) * (b.input - a.input);
        if (change < leastChange) { leastChange = change; least = i; }
      }
      out.splice(least, 1);
    }
    return out;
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
    var ids = CHANNELS[colorMode === 'RGB' ? 'RGB' : 'CMYK'];
    var values = [4, ACV_CURVES];
    for (var c = 0; c < ACV_CURVES; c++) {
      var points = toACVPoints(ids[c] && curves[ids[c]]);
      values.push(points.length);
      points.forEach(function (p) { values.push(p.output, p.input); });
    }
    var bytes = new Uint8Array(values.length * 2);
    var view = new DataView(bytes.buffer);
    values.forEach(function (v, i) { view.setInt16(i * 2, v, false); });
    return bytes;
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
    if (curveCount < 1) {
      throw new Error('ACV file holds no curves.');
    }

    var mode = targetMode === 'RGB' ? 'RGB' : 'CMYK';
    var ids = CHANNELS[mode];
    var curves = {};
    var offset = 4;

    function next() {
      if (offset + 2 > bytes.byteLength) throw new Error('ACV file is damaged or incomplete.');
      var v = view.getInt16(offset, false);
      offset += 2;
      return v;
    }

    for (var c = 0; c < curveCount && c < ids.length; c++) {
      var points = [];
      for (var left = next(); left > 0; left--) {
        var output = next();
        var input = next();
        points.push({ x: clamp(input / 255, 0, 1), y: clamp(output / 255, 0, 1) });
      }
      curves[ids[c]] = points.length >= 2 ? points.sort(byX) : identityPoints();
    }
    ids.forEach(function (id) {
      curves[id] = curves[id] || identityPoints();
    });
    return { colorMode: mode, interpolation: 'smooth', curves: curves };
  }

  return {
    encodeJSON: encodeJSON,
    decodeJSON: decodeJSON,
    encodeACV: encodeACV,
    decodeACV: decodeACV
  };
});
