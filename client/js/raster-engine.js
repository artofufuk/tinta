/**
 * Tinta - Raster Photo Engine (Node.js + HTML5 Canvas 2D)
 * Grades linked PlacedItem photos directly inside Adobe Illustrator without opening Photoshop:
 *  - 1200px working copy for the live preview, original resolution for the commit
 *  - Native C++20 core (bin/tinta-core) when it is installed, the same math in JavaScript otherwise
 *  - 64-bin RGB + CMYK + luminance histogram of the photo
 *  - PNG output that keeps the print size of the source photo
 *
 * The panel calls renderPreview and renderFullResCommit between two host calls and waits for
 * the path they return, so neither of them throws: a photo that cannot be rendered gives null.
 */
(function (root, factory) {
  var api = factory();
  if (typeof window !== 'undefined') {
    window.TintaRaster = api;
  } else if (root) {
    root.TintaRaster = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PREVIEW_MAX_DIM = 1200;
  var MAX_CACHED_PHOTOS = 6;
  var PREVIEW_FILES_KEPT = 2; // Illustrator may still be reading the one before the newest
  var NATIVE_PROTOCOL = 2; // PROTOCOL_VERSION in core/include/tinta/grade_header.hpp
  var NATIVE_MIN_PIXELS = 4096; // below this, starting a process costs more than it saves
  var PIXELS_PER_METER_AT_72_PPI = 72 / 0.0254;

  function getNode(mod) {
    try {
      var req = (typeof window !== 'undefined' && (window.cep_node ? window.cep_node.require : window.require)) ||
        (typeof require === 'function' ? require : null);
      return req ? req(mod) : null;
    } catch (e) {
      return null;
    }
  }

  function getMath() {
    return (typeof window !== 'undefined' && window.TintaMath) ||
      (typeof require === 'function' ? require('./curve-math.js') : null);
  }

  function reportError(action, error) {
    if (typeof console !== 'undefined') console.error('Tinta: ' + action + ' failed', error);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function clampByte(v) {
    return v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
  }

  function shortHash(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  // ---------------------------------------------------------------------------
  // Grade settings: the panel state checked once and shared by both engines
  // ---------------------------------------------------------------------------
  function number(v, fallback) {
    var n = Number(v);
    return v === null || v === undefined || !isFinite(n) ? fallback : n;
  }

  function readTriple(v) {
    return [number(v && v[0], 0), number(v && v[1], 0), number(v && v[2], 0)];
  }

  /**
   * Turn panel parameters into complete numeric settings. Effects that would change nothing are null.
   */
  function readSettings(params) {
    var math = getMath();
    var mode = params.colorMode === 'CMYK' ? 'CMYK' : 'RGB';
    var curves = params.curves || {};
    var luts = math.buildChannelLUTs(mode, curves, params.interpolation, params.step5, params.levels || null);
    var til = params.autoClampTil ? number(params.til, 400) : 400;
    var s = {
      mode: mode,
      master: math.applyToneModifiersToLUT(
        math.buildLUT(curves.master, params.interpolation, params.step5), params.levels || null, mode === 'CMYK'
      ),
      luts: mode === 'RGB' ? [luts.r, luts.g, luts.b] : [luts.c, luts.m, luts.y, luts.k],
      luminosityOnly: !!params.luminosityOnly,
      til: til > 0 && til < 400 ? til : 0,
      maxK: number(params.maxK, 100),
      temp: number(params.temp, 0),
      tint: number(params.tint, 0),
      vibrance: number(params.vibrance, 0),
      saturation: number(params.saturation, 0),
      hueShift: number(params.hueShift, 0),
      blackWhite: null, splitTone: null, wheels: null, selective: null, gradientMap: null, grain: null,
      softProof: !!params.softProofCmyk,
      pixelScale: clamp(number(params.pixelScale, 1), 0.001, 1)
    };

    var bw = params.bw;
    if (bw && bw.enabled) s.blackWhite = [number(bw.r, 0.3), number(bw.g, 0.59), number(bw.b, 0.11)];

    var sp = params.splitTone;
    if (sp && sp.enabled && (sp.shadowSat > 0 || sp.highlightSat > 0)) {
      s.splitTone = [
        number(sp.shadowHue, 210), number(sp.shadowSat, 0), number(sp.highlightHue, 40),
        number(sp.highlightSat, 0), number(sp.balance, 0)
      ];
    }

    var wh = params.wheels;
    if (wh) {
      var wheels = [wh.liftX, wh.liftY, wh.gammaX, wh.gammaY, wh.gainX, wh.gainY].map(function (v) { return number(v, 0); });
      if (Math.max(Math.hypot(wheels[0], wheels[1]), Math.hypot(wheels[2], wheels[3]), Math.hypot(wheels[4], wheels[5])) >= 0.01) {
        s.wheels = wheels;
      }
    }

    var sel = params.selectiveColor;
    if (sel && sel.active && sel.ranges) {
      var names = Object.keys(sel.ranges);
      for (var i = 0; i < names.length; i++) {
        var r = sel.ranges[names[i]];
        if (r && (r.c || r.m || r.y || r.k)) {
          s.selective = s.selective || {};
          s.selective[names[i]] = [number(r.c, 0), number(r.m, 0), number(r.y, 0), number(r.k, 0)];
        }
      }
    }

    var gm = params.gradientMap;
    var mix = gm ? clamp(number(gm.mix, 100), 0, 100) : 0;
    if (gm && gm.enabled && mix > 0 && gm.c0 && gm.c1 && gm.c2) {
      s.gradientMap = { reverse: !!gm.reverse, mix: mix, c0: readTriple(gm.c0), c1: readTriple(gm.c1), c2: readTriple(gm.c2) };
    }

    var gr = params.grain;
    if (gr) {
      var grain = {
        amount: Math.max(0, number(gr.amount, 0)),
        size: clamp(Math.floor(number(gr.size, 1)), 1, 3),
        mono: gr.mono !== false,
        vignette: number(gr.vignette, 0),
        halation: Math.max(0, number(gr.halation, 0))
      };
      if (grain.amount || grain.vignette || grain.halation) s.grain = grain;
    }
    return s;
  }

  function isIdentityLUT(lut) {
    for (var i = 0; i < lut.length; i++) {
      if (Math.abs(lut[i] - i / (lut.length - 1)) > 1e-6) return false;
    }
    return true;
  }

  /** True when grading with these settings would only copy the photo. */
  function isNeutral(s) {
    return !s.temp && !s.tint && !s.vibrance && !s.saturation && Math.abs(s.hueShift) <= 0.5 &&
      !s.blackWhite && !s.splitTone && !s.wheels && !s.selective && !s.gradientMap && !s.grain && !s.softProof &&
      // An RGB pixel separates to at most 300% ink, so higher limits never take effect
      (s.mode === 'RGB' || s.til === 0 || s.til >= 300 || s.luminosityOnly) &&
      isIdentityLUT(s.master) && s.luts.every(isIdentityLUT);
  }

  // ---------------------------------------------------------------------------
  // Native core
  // ---------------------------------------------------------------------------
  var nativeBinPath = null;
  var nativeChecked = false;

  /** Folder of the extension from CEP, which answers with an encoded file:// address. */
  function extensionRoot() {
    if (typeof window === 'undefined' || !window.__adobe_cep__ || !window.__adobe_cep__.getSystemPath) return null;
    try {
      var folder = String(window.__adobe_cep__.getSystemPath('extension'));
      if (/^file:/i.test(folder)) {
        folder = decodeURIComponent(folder.replace(/^file:\/\//i, ''));
        folder = folder.replace(/^\/([A-Za-z]:)/, '$1'); // file:///C:/... on Windows
      }
      return folder || null;
    } catch (e) {
      return null;
    }
  }

  function resolveNativeBin() {
    if (nativeChecked) return nativeBinPath;
    nativeChecked = true;
    var fs = getNode('fs');
    var path = getNode('path');
    var cp = getNode('child_process');
    if (!fs || !path || !cp) return null;

    var roots = [];
    if (extensionRoot()) roots.push(extensionRoot());
    // __dirname is client/js under Node.js and client/ inside a CEP panel
    if (typeof __dirname !== 'undefined') roots.push(path.resolve(__dirname, '../..'), path.resolve(__dirname, '..'));

    for (var i = 0; i < roots.length; i++) {
      for (var j = 0; j < 2; j++) {
        var candidate = path.join(roots[i], 'bin', j === 0 ? 'tinta-core' : 'tinta-core.exe');
        try {
          if (!fs.existsSync(candidate)) continue;
          var version = String(cp.execFileSync(candidate, ['version'], { timeout: 5000, windowsHide: true }));
          if (new RegExp('protocol ' + NATIVE_PROTOCOL + '\\b').test(version)) {
            nativeBinPath = candidate;
            return nativeBinPath;
          }
        } catch (e) {
          reportError('starting ' + candidate, e);
        }
      }
    }
    return null;
  }

  function serializeNativeHeader(s) {
    var parts = [
      'mode=' + s.mode, 'lum=' + (s.luminosityOnly ? 1 : 0), 'soft=' + (s.softProof ? 1 : 0),
      'autoTil=' + (s.til ? 1 : 0), 'til=' + (s.til || 400), 'maxK=' + s.maxK,
      'hue=' + s.hueShift, 'temp=' + s.temp, 'tint=' + s.tint, 'vib=' + s.vibrance, 'sat=' + s.saturation,
      'scale=' + s.pixelScale
    ];
    function addLUT(key, lut) {
      parts.push(key + '=' + lut.map(function (v) { return +v.toFixed(7); }).join(','));
    }
    addLUT('lutM', s.master);
    for (var i = 0; i < s.luts.length; i++) addLUT('lut' + i, s.luts[i]);
    if (s.blackWhite) parts.push('bw=' + s.blackWhite.join(','));
    if (s.splitTone) parts.push('split=' + s.splitTone.join(','));
    if (s.wheels) parts.push('wh=' + s.wheels.join(','));
    if (s.selective) {
      Object.keys(s.selective).forEach(function (name) { parts.push('sel_' + name + '=' + s.selective[name].join(',')); });
    }
    if (s.gradientMap) {
      var gm = s.gradientMap;
      parts.push('gm=' + [gm.reverse ? 1 : 0, gm.mix].concat(gm.c0, gm.c1, gm.c2).join(','));
    }
    if (s.grain) {
      var g = s.grain;
      parts.push('gr=' + [g.amount, g.size, g.mono ? 1 : 0, g.vignette, g.halation].join(','));
    }
    return parts.join(';') + '\n';
  }

  /** Run a grade command of the native core. Gives null when JavaScript has to do the work. */
  function runNative(command, extraArgs, data, width, height, settings) {
    if (width * height < NATIVE_MIN_PIXELS) return null;
    var bin = resolveNativeBin();
    if (!bin) return null;
    var B = getNode('buffer').Buffer;
    try {
      return getNode('child_process').execFileSync(bin, [command, String(width), String(height)].concat(extraArgs), {
        input: B.concat([B.from(serializeNativeHeader(settings), 'utf8'), B.from(data.buffer, data.byteOffset, data.byteLength)]),
        maxBuffer: data.byteLength + (1 << 20),
        windowsHide: true
      });
    } catch (e) {
      reportError('native ' + command, e);
      if (typeof e.status !== 'number') nativeBinPath = null; // it does not even start: stop trying
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // JavaScript engine. Stages, order and constants are those of core/src/pixel_pipeline.cpp;
  // tests/native-core.test.mjs holds the two together.
  // ---------------------------------------------------------------------------
  function hueToRgbUnit(hDeg) {
    var h = (((hDeg % 360) + 360) % 360) / 60;
    var x = 1 - Math.abs((h % 2) - 1);
    if (h < 1) return [1, x, 0];
    if (h < 2) return [x, 1, 0];
    if (h < 3) return [0, 1, x];
    if (h < 4) return [0, x, 1];
    if (h < 5) return [x, 0, 1];
    return [1, 0, x];
  }

  /** Wheel position -> RGB direction: the angle is the hue, the radius the strength. */
  function wheelVector(x, y) {
    var radius = Math.min(1, Math.hypot(x, y));
    if (radius < 0.01) return [0, 0, 0];
    var rgb = hueToRgbUnit(Math.atan2(-y, x) * 180 / Math.PI);
    var avg = (rgb[0] + rgb[1] + rgb[2]) / 3;
    return [(rgb[0] - avg) * radius, (rgb[1] - avg) * radius, (rgb[2] - avg) * radius];
  }

  function toByteLUT(lut) {
    var out = new Uint8Array(256);
    for (var i = 0; i < 256; i++) out[i] = clampByte(lut[i] * 255);
    return out;
  }

  /** Each stage below works on one row of pixels held as three Float32Array planes. */
  function curvesRGB(s) {
    var lutR = toByteLUT(s.luts[0]), lutG = toByteLUT(s.luts[1]), lutB = toByteLUT(s.luts[2]);
    return function (src, p, r, g, b, n) {
      for (var x = 0; x < n; x++, p += 4) {
        r[x] = lutR[src[p]];
        g[x] = lutG[src[p + 1]];
        b[x] = lutB[src[p + 2]];
      }
    };
  }

  /** Ink share (max - channel) / max of a pixel as a curve index, rounded in whole numbers. */
  function inkIndex(max, channel) {
    return max > 0 ? ((510 * (max - channel) + max) / (2 * max)) | 0 : 0;
  }

  function curvesCMYK(s) {
    var lutC = new Float32Array(s.luts[0]), lutM = new Float32Array(s.luts[1]);
    var lutY = new Float32Array(s.luts[2]), lutK = new Float32Array(s.luts[3]);
    var til = s.til / 100;
    var kCap = Math.min(s.maxK > 0 ? s.maxK / 100 : 1, til);
    return function (src, p, r, g, b, n) {
      for (var x = 0; x < n; x++, p += 4) {
        var cr = src[p], cg = src[p + 1], cb = src[p + 2];
        var mx = cr > cg ? (cr > cb ? cr : cb) : (cg > cb ? cg : cb);
        var c = lutC[inkIndex(mx, cr)];
        var m = lutM[inkIndex(mx, cg)];
        var y = lutY[inkIndex(mx, cb)];
        var k = lutK[255 - mx];
        if (til > 0 && c + m + y + k > til) {
          // Move neutral CMY to black first, then scale CMY into what black leaves
          var d = Math.min(c, m, y, Math.max(0, kCap - k), (c + m + y + k - til) * 0.5);
          c -= d; m -= d; y -= d; k += d;
          var cmy = c + m + y;
          if (cmy + k > til + 1e-7) {
            k = Math.min(k, kCap);
            var scale = cmy > 1e-6 ? Math.min(1, Math.max(0, til - k) / cmy) : 1;
            c *= scale; m *= scale; y *= scale;
          }
        }
        var paper = 255 * (1 - k);
        r[x] = (1 - c) * paper;
        g[x] = (1 - m) * paper;
        b[x] = (1 - y) * paper;
      }
    };
  }

  /** Photoshop luminosity blend: SetLum followed by ClipColor. */
  function curvesLuminosity(s) {
    var master = toByteLUT(s.master), isCMYK = s.mode === 'CMYK';
    return function (src, p, rr, gg, bb, n) {
      for (var x = 0; x < n; x++, p += 4) {
        var r = src[p], g = src[p + 1], b = src[p + 2];
        var y0 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var y1 = isCMYK ? 255 - master[clampByte(255 - y0)] : master[clampByte(y0)];
        var d = y1 - y0;
        r += d; g += d; b += d;
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (mn < 0 && y1 > mn) {
          var lo = y1 / (y1 - mn);
          r = y1 + (r - y1) * lo; g = y1 + (g - y1) * lo; b = y1 + (b - y1) * lo;
        }
        if (mx > 255 && mx > y1) {
          var hi = (255 - y1) / (mx - y1);
          r = y1 + (r - y1) * hi; g = y1 + (g - y1) * hi; b = y1 + (b - y1) * hi;
        }
        rr[x] = r; gg[x] = g; bb[x] = b;
      }
    };
  }

  function tempTint(s) {
    var temp = s.temp / 100, tint = s.tint / 100;
    var dr = temp * 36 + tint * 14, dg = -tint * 28, db = -temp * 36 + tint * 14;
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var t = 2 * (0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255 - 1;
        var w = 1 - t * t;
        r[x] += dr * w; g[x] += dg * w; b[x] += db * w;
      }
    };
  }

  function vibranceSaturation(s) {
    var vib = s.vibrance / 100, sat = s.saturation / 100;
    return function (rr, gg, bb, n) {
      for (var x = 0; x < n; x++) {
        var r = rr[x], g = gg[x], b = bb[x];
        var y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var current = mx > 0 ? (mx - mn) / mx : 0;
        var f = 1 + sat + vib * (1 - current) * (r > g && g > b ? 0.65 : 1); // guard skin tones
        rr[x] = y + (r - y) * f; gg[x] = y + (g - y) * f; bb[x] = y + (b - y) * f;
      }
    };
  }

  /** Rotation around the gray axis. */
  function hueRotation(s) {
    var rad = s.hueShift * Math.PI / 180;
    var cos = Math.cos(rad), sin = Math.sin(rad) / Math.sqrt(3), k = (1 - cos) / 3;
    var m0 = cos + k, m1 = k - sin, m2 = k + sin;
    return function (rr, gg, bb, n) {
      for (var x = 0; x < n; x++) {
        var r = rr[x], g = gg[x], b = bb[x];
        rr[x] = m0 * r + m1 * g + m2 * b;
        gg[x] = m2 * r + m0 * g + m1 * b;
        bb[x] = m1 * r + m2 * g + m0 * b;
      }
    };
  }

  function blackWhite(s) {
    var sum = s.blackWhite[0] + s.blackWhite[1] + s.blackWhite[2];
    var norm = sum > 1e-4 ? 1 / sum : 1;
    var wr = s.blackWhite[0] * norm, wg = s.blackWhite[1] * norm, wb = s.blackWhite[2] * norm;
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) r[x] = g[x] = b[x] = r[x] * wr + g[x] * wg + b[x] * wb;
    };
  }

  function splitTone(s) {
    var sh = hueToRgbUnit(s.splitTone[0]), hi = hueToRgbUnit(s.splitTone[2]);
    var shAmount = Math.max(0, s.splitTone[1]) / 100 * 0.42, hiAmount = Math.max(0, s.splitTone[3]) / 100 * 0.42;
    var pivot = clamp(0.5 - s.splitTone[4] / 200, 0.15, 0.85);
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var y = clamp((0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255, 0, 1);
        var low = y < pivot ? 1 - y / pivot : 0;
        var high = y > pivot ? (y - pivot) / (1 - pivot) : 0;
        var ws = low * low * shAmount, wh = high * high * hiAmount, keep = 1 - ws - wh;
        r[x] = r[x] * keep + 255 * (sh[0] * ws + hi[0] * wh);
        g[x] = g[x] * keep + 255 * (sh[1] * ws + hi[1] * wh);
        b[x] = b[x] * keep + 255 * (sh[2] * ws + hi[2] * wh);
      }
    };
  }

  function colorWheels(s) {
    var w = s.wheels;
    var lift = wheelVector(w[0], w[1]), gamma = wheelVector(w[2], w[3]), gain = wheelVector(w[4], w[5]);
    var lr = lift[0], lg = lift[1], lb = lift[2], mr = gamma[0], mg = gamma[1], mb = gamma[2], hr = gain[0], hg = gain[1], hb = gain[2];
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var y = clamp((0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255, 0, 1);
        var wl = (1 - y) * (1 - y) * 85, wm = 4 * y * (1 - y) * 75, wh = y * y * 85;
        r[x] += lr * wl + mr * wm + hr * wh;
        g[x] += lg * wl + mg * wm + hg * wh;
        b[x] += lb * wl + mb * wm + hb * wh;
      }
    };
  }

  /** Warm red-amber glow on bright highlights. */
  function halation(s) {
    var amount = s.grain.halation / 100;
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var y = (0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255;
        if (y > 0.68) {
          var glow = (y - 0.68) / 0.32 * amount;
          r[x] += glow * 48; g[x] += glow * 14; b[x] -= glow * 18;
        }
      }
    };
  }

  function selectiveColor(s) {
    // C, M and Y each take the K delta too: that is what black ink does to R, G and B
    function deltas(name) {
      var d = s.selective[name] || [0, 0, 0, 0];
      return [(d[0] + d[3]) * 2.55, (d[1] + d[3]) * 2.55, (d[2] + d[3]) * 2.55];
    }
    var R = deltas('reds'), Y = deltas('yellows'), G = deltas('greens'), C = deltas('cyans'), B = deltas('blues');
    var M = deltas('magentas'), W = deltas('whites'), K = deltas('blacks'), N = deltas('neutrals');
    return function (rr, gg, bb, n) {
      for (var x = 0; x < n; x++) {
        var r = rr[x] / 255, g = gg[x] / 255, b = bb[x] / 255;
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var wr = r - (g > b ? g : b), wg = g - (r > b ? r : b), wb = b - (r > g ? r : g);
        var wy = (r < g ? r : g) - b, wc = (g < b ? g : b) - r, wm = (r < b ? r : b) - g;
        var wk = 1 - mx, wn = 1 - (Math.abs(mx - 0.5) + Math.abs(mn - 0.5));
        var dr = 0, dg = 0, db = 0;
        if (wr > 0) { dr += R[0] * wr; dg += R[1] * wr; db += R[2] * wr; }
        if (wy > 0) { dr += Y[0] * wy; dg += Y[1] * wy; db += Y[2] * wy; }
        if (wg > 0) { dr += G[0] * wg; dg += G[1] * wg; db += G[2] * wg; }
        if (wc > 0) { dr += C[0] * wc; dg += C[1] * wc; db += C[2] * wc; }
        if (wb > 0) { dr += B[0] * wb; dg += B[1] * wb; db += B[2] * wb; }
        if (wm > 0) { dr += M[0] * wm; dg += M[1] * wm; db += M[2] * wm; }
        if (mn > 0) { dr += W[0] * mn; dg += W[1] * mn; db += W[2] * mn; }
        if (wk > 0) { dr += K[0] * wk; dg += K[1] * wk; db += K[2] * wk; }
        if (wn > 0) { dr += N[0] * wn; dg += N[1] * wn; db += N[2] * wn; }
        rr[x] -= dr; gg[x] -= dg; bb[x] -= db;
      }
    };
  }

  function gradientMap(s) {
    var gm = s.gradientMap, mix = gm.mix / 100, keep = 1 - mix, c0 = gm.c0, c1 = gm.c1, c2 = gm.c2;
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var y = clamp((0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255, 0, 1);
        if (gm.reverse) y = 1 - y;
        var low = y < 0.5 ? y * 2 : 1, high = y < 0.5 ? 0 : y * 2 - 1;
        r[x] = r[x] * keep + (c0[0] + (c1[0] - c0[0]) * low + (c2[0] - c1[0]) * high) * mix;
        g[x] = g[x] * keep + (c0[1] + (c1[1] - c0[1]) * low + (c2[1] - c1[1]) * high) * mix;
        b[x] = b[x] * keep + (c0[2] + (c1[2] - c0[2]) * low + (c2[2] - c1[2]) * high) * mix;
      }
    };
  }

  /** CMYK press simulation: tames unprintable colors and adds a paper and ink floor. */
  function softProof() {
    return function (r, g, b, n) {
      for (var x = 0; x < n; x++) {
        var y = 0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x];
        r[x] = 12 + (y + (r[x] - y) * 0.86) * 0.93;
        g[x] = 12 + (y + (g[x] - y) * 0.82) * 0.93;
        b[x] = 14 + (y + (b[x] - y) * 0.78) * 0.91;
      }
    };
  }

  function vignette(s, width, height) {
    var amount = s.grain.vignette / 100 * 0.65;
    var cx = width * 0.5, cy = height * 0.5, inv = 1 / Math.max(1, cx * cx + cy * cy);
    return function (r, g, b, n, py) {
      var dy2 = (py - cy) * (py - cy);
      for (var x = 0; x < n; x++) {
        var dist = ((x - cx) * (x - cx) + dy2) * inv; // 0 center -> 1 corners
        var f = 1 + amount * dist * dist;
        r[x] *= f; g[x] *= f; b[x] *= f;
      }
    };
  }

  function filmGrain(s) {
    // Grain cells are 1-3 pixels of the full-resolution photo. In a smaller preview a cell can
    // fall below one pixel; averaging the cells a pixel covers leaves proportionally less noise.
    var size = s.grain.size * s.pixelScale;
    var cell = Math.max(1, Math.floor(size + 0.5));
    var strength = s.grain.amount / 100 * 52 * Math.min(1, size);
    var mono = s.grain.mono;
    return function (r, g, b, n, py) {
      var rowSeed = Math.imul((py / cell) | 0, 668265263);
      for (var x = 0; x < n; x++) {
        var seed = (Math.imul((x / cell) | 0, 374761393) + rowSeed) ^ 0x5bf03635;
        seed = Math.imul(seed ^ (seed >>> 13), 1274126177);
        // Film grain peaks in the midtones and stays gentle in pure black and white
        var t = 2 * (0.2126 * r[x] + 0.7152 * g[x] + 0.0722 * b[x]) / 255 - 1;
        var amp = strength * (0.35 + 0.65 * (1 - t * t));
        var n1 = (((seed ^ (seed >>> 16)) >>> 0) / 2147483648 - 1) * amp;
        r[x] += n1;
        if (mono) {
          g[x] += n1; b[x] += n1;
        } else {
          var s2 = Math.imul(seed ^ 0x27d4eb2d, 1597334677);
          var s3 = Math.imul(s2 ^ 0x165667b1, 2246822519);
          g[x] += (((s2 ^ (s2 >>> 15)) >>> 0) / 2147483648 - 1) * amp;
          b[x] += (((s3 ^ (s3 >>> 16)) >>> 0) / 2147483648 - 1) * amp;
        }
      }
    };
  }

  function buildStages(s, width, height) {
    var stages = [];
    if (s.temp || s.tint) stages.push(tempTint(s));
    if (s.vibrance || s.saturation) stages.push(vibranceSaturation(s));
    if (Math.abs(s.hueShift) > 0.5) stages.push(hueRotation(s));
    if (s.blackWhite) stages.push(blackWhite(s));
    if (s.splitTone) stages.push(splitTone(s));
    if (s.wheels) stages.push(colorWheels(s));
    if (s.grain && s.grain.halation) stages.push(halation(s));
    if (s.selective) stages.push(selectiveColor(s));
    if (s.gradientMap) stages.push(gradientMap(s));
    if (s.softProof) stages.push(softProof());
    if (s.grain && s.grain.vignette) stages.push(vignette(s, width, height));
    if (s.grain && s.grain.amount) stages.push(filmGrain(s));
    return stages;
  }

  /** Grade RGBA bytes; `src` and `dst` may be the same array. */
  function gradeInJavaScript(src, dst, width, height, s) {
    var loadRow = s.luminosityOnly ? curvesLuminosity(s) : s.mode === 'CMYK' ? curvesCMYK(s) : curvesRGB(s);
    var stages = buildStages(s, width, height);
    var r = new Float32Array(width), g = new Float32Array(width), b = new Float32Array(width);
    for (var y = 0; y < height; y++) {
      var p = y * width * 4;
      loadRow(src, p, r, g, b, width);
      for (var i = 0; i < stages.length; i++) stages[i](r, g, b, width, y);
      for (var x = 0; x < width; x++, p += 4) {
        var alpha = src[p + 3];
        if (alpha === 0) {
          dst[p] = src[p]; dst[p + 1] = src[p + 1]; dst[p + 2] = src[p + 2];
        } else {
          dst[p] = clampByte(r[x]); dst[p + 1] = clampByte(g[x]); dst[p + 2] = clampByte(b[x]);
        }
        dst[p + 3] = alpha;
      }
    }
  }

  /**
   * Grade an ImageData buffer (src -> dst): tone curves with levels, temperature, tint, vibrance,
   * saturation, hue, black and white, split toning, color wheels, halation, selective color,
   * gradient map, soft proof, vignette and grain. Alpha is copied.
   */
  function gradeImageData(src, dst, params) {
    var settings = readSettings(params);
    var width = src.width || src.data.length >> 2;
    var height = src.height || 1;
    var out = runNative('grade-rgba', [], src.data, width, height, settings);
    if (out && out.length === dst.data.length) dst.data.set(out);
    else gradeInJavaScript(src.data, dst.data, width, height, settings);
  }

  // ---------------------------------------------------------------------------
  // PNG output
  // ---------------------------------------------------------------------------
  var crcTable = null;

  function crc32(buf) {
    var zlib = getNode('zlib');
    if (zlib.crc32) return zlib.crc32(buf); // Node.js 22 and later
    if (!crcTable) {
      crcTable = new Int32Array(256);
      for (var i = 0; i < 256; i++) {
        var c = i;
        for (var k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
        crcTable[i] = c;
      }
    }
    var crc = -1;
    for (var p = 0; p < buf.length; p++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[p]) & 255];
    return ~crc >>> 0;
  }

  function pngChunk(type, data) {
    var B = getNode('buffer').Buffer;
    var chunk = B.alloc(data.length + 12);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write(type, 4, 'latin1');
    chunk.set(data, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
    return chunk;
  }

  /** PNG file for RGBA bytes, without an alpha channel when every pixel is opaque. */
  function encodePNG(data, width, height, fast, pixelsPerMeter) {
    var B = getNode('buffer').Buffer;
    var zlib = getNode('zlib');
    var channels = 3;
    for (var a = 3; a < data.length; a += 4) {
      if (data[a] !== 255) { channels = 4; break; }
    }
    // Every row stores its difference to the row above (filter 2), the first one to a black row
    var raw = B.alloc((width * channels + 1) * height);
    var above = width * 4;
    for (var y = 0, o = 0, p = 0; y < height; y++) {
      raw[o++] = 2;
      for (var end = p + above; p < end; p += 4) {
        raw[o++] = data[p] - (y > 0 ? data[p - above] : 0);
        raw[o++] = data[p + 1] - (y > 0 ? data[p + 1 - above] : 0);
        raw[o++] = data[p + 2] - (y > 0 ? data[p + 2 - above] : 0);
        if (channels === 4) raw[o++] = data[p + 3] - (y > 0 ? data[p + 3 - above] : 0);
      }
    }
    var header = B.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = channels === 3 ? 2 : 6;
    var chunks = [B.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header)];
    if (pixelsPerMeter > 0) {
      var density = B.alloc(9);
      density.writeUInt32BE(pixelsPerMeter, 0);
      density.writeUInt32BE(pixelsPerMeter, 4);
      density[8] = 1;
      chunks.push(pngChunk('pHYs', density));
    }
    // Strategy 3 is Z_RLE, the fastest one that still compresses flat areas
    chunks.push(pngChunk('IDAT', zlib.deflateSync(raw, fast ? { level: 1, strategy: 3 } : { level: 1 })), pngChunk('IEND', B.alloc(0)));
    return B.concat(chunks);
  }

  /** Grade RGBA bytes into a PNG file. The JavaScript engine reuses `data` for the result when it may. */
  function renderPNG(data, width, height, settings, options) {
    var density = Math.round(options.pixelsPerMeter) || 0;
    var png = runNative('grade-png', [options.fast ? 'fast' : 'small', String(density)], data, width, height, settings);
    if (png) return png;
    var out = options.reuseInput ? data : new Uint8ClampedArray(data.length);
    gradeInJavaScript(data, out, width, height, settings);
    return encodePNG(out, width, height, options.fast, density);
  }

  // ---------------------------------------------------------------------------
  // Source photos
  // ---------------------------------------------------------------------------
  function sniffMime(buf) {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
    if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return 'image/webp';
    return null;
  }

  function exifPixelsPerMeter(buf, start, end) {
    var little = buf[start] === 0x49;
    function u16(p) { return p + 2 > end ? 0 : little ? buf.readUInt16LE(p) : buf.readUInt16BE(p); }
    function u32(p) { return p + 4 > end ? 0 : little ? buf.readUInt32LE(p) : buf.readUInt32BE(p); }
    var ifd = start + u32(start + 4);
    var count = u16(ifd);
    var resolution = 0, unit = 2;
    for (var i = 0; i < count; i++) {
      var field = ifd + 2 + i * 12;
      if (u16(field) === 0x011a) {
        var value = start + u32(field + 8);
        resolution = u32(value) / (u32(value + 4) || 1);
      } else if (u16(field) === 0x0128) {
        unit = u16(field + 8);
      }
    }
    return unit === 3 ? resolution * 100 : unit === 2 ? resolution / 0.0254 : 0;
  }

  /** Print density stored in a PNG or JPEG file, 0 when it holds none. */
  function readPixelsPerMeter(buf) {
    var p, size;
    if (sniffMime(buf) === 'image/png') {
      for (p = 8; p + 12 <= buf.length; p += size + 12) {
        size = buf.readUInt32BE(p);
        var type = buf.toString('latin1', p + 4, p + 8);
        if (type === 'pHYs' && p + 17 <= buf.length) return buf[p + 16] === 1 ? buf.readUInt32BE(p + 8) : 0;
        if (type === 'IDAT') return 0;
      }
      return 0;
    }
    if (sniffMime(buf) !== 'image/jpeg') return 0;
    for (p = 2; p + 4 <= buf.length && buf[p] === 0xff; p += size + 2) {
      var marker = buf[p + 1];
      size = buf.readUInt16BE(p + 2);
      if (marker === 0xda || size < 2) return 0;
      if (marker === 0xe0 && size >= 14 && buf.toString('latin1', p + 4, p + 8) === 'JFIF' && p + 14 <= buf.length) {
        var perUnit = buf.readUInt16BE(p + 12);
        if (buf[p + 11] === 1 && perUnit > 1) return perUnit / 0.0254;
        if (buf[p + 11] === 2 && perUnit > 1) return perUnit * 100;
      }
      if (marker === 0xe1 && size >= 16 && buf.toString('latin1', p + 4, p + 8) === 'Exif') {
        var density = exifPixelsPerMeter(buf, p + 10, Math.min(buf.length, p + 2 + size));
        if (density > 0) return density;
      }
    }
    return 0;
  }

  /**
   * Extract a true 64-bin RGB + CMYK + luminance histogram from pixel ImageData.
   */
  function extractHistogram(imgData) {
    function bins() {
      var a = new Array(64);
      for (var i = 0; i < 64; i++) a[i] = 0;
      return a;
    }
    var h = {
      master: bins(),
      r: bins(), g: bins(), b: bins(),
      c: bins(), m: bins(), y: bins(), k: bins()
    };

    var data = imgData.data;
    var stride = data.length >> 2 > 400000 ? 8 : 4;

    for (var i = 0; i < data.length; i += stride) {
      if (data[i + 3] === 0) continue;
      var r = data[i], g = data[i + 1], b = data[i + 2];
      h.r[r >> 2]++;
      h.g[g >> 2]++;
      h.b[b >> 2]++;
      h.master[(0.2126 * r + 0.7152 * g + 0.0722 * b + 0.5) >> 2]++;

      // Ink = (max - channel) / max, black = 1 - max
      var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var scale = mx > 0 ? 63 / mx : 0;
      h.c[((mx - r) * scale + 0.5) | 0]++;
      h.m[((mx - g) * scale + 0.5) | 0]++;
      h.y[((mx - b) * scale + 0.5) | 0]++;
      h.k[((255 - mx) * (63 / 255) + 0.5) | 0]++;
    }
    return h;
  }

  // Photos stay cached until newer scans push them out. The photos of the newest scan are
  // never dropped, however many are selected: the panel still has to preview and commit them.
  var cache = {}; // keyed by filePath
  var scan = 0;
  var loadsInFlight = 0;

  function touch(entry) {
    entry.scan = scan;
    entry.used = Date.now();
    return entry;
  }

  function evictOldPhotos() {
    var paths = Object.keys(cache);
    var old = paths.filter(function (p) { return cache[p].scan !== scan; });
    old.sort(function (a, b) { return cache[a].used - cache[b].used; });
    for (var i = 0; i < old.length && paths.length - i > MAX_CACHED_PHOTOS; i++) dispose(old[i]);
  }

  function decodePhoto(filePath, stat, buf, mime) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(new Blob([buf], { type: mime }));
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        try {
          var natW = img.naturalWidth || img.width;
          var natH = img.naturalHeight || img.height;
          var scale = Math.min(1, PREVIEW_MAX_DIM / Math.max(natW, natH));
          var width = Math.max(1, Math.round(natW * scale));
          var height = Math.max(1, Math.round(natH * scale));
          var preview = readPixels(img, width, height);
          resolve({
            filePath: filePath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            img: img,
            natW: natW,
            natH: natH,
            pixelsPerMeter: readPixelsPerMeter(buf),
            previewSrc: preview,
            tempFiles: [],
            lastCommit: null,
            histogram: extractHistogram(preview)
          });
        } catch (e) {
          reportError('reading ' + filePath, e);
          resolve(null);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  /** Pixels of an image drawn at the given size. */
  function readPixels(img, width, height) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);
    var pixels = ctx.getImageData(0, 0, width, height);
    canvas.width = canvas.height = 0; // free the canvas memory without waiting for the collector
    return pixels;
  }

  /**
   * Load a linked image file from disk: a 1200px copy for previews, its histogram and size.
   * Resolves to null for a missing file or a format the panel cannot read.
   */
  function load(filePath) {
    var fs = getNode('fs');
    if (!fs || !filePath) return Promise.resolve(null);
    if (loadsInFlight === 0) scan++; // the panel starts the loads of one scan together
    loadsInFlight++;

    var loading;
    try {
      var stat = fs.statSync(filePath);
      var existing = cache[filePath];
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        loading = Promise.resolve(existing);
      } else {
        var buf = fs.readFileSync(filePath);
        var mime = sniffMime(buf);
        loading = mime ? decodePhoto(filePath, stat, buf, mime) : Promise.resolve(null);
      }
    } catch (e) {
      loading = Promise.resolve(null);
    }

    return loading.then(function (entry) {
      loadsInFlight--;
      if (entry) {
        var previous = cache[filePath];
        if (previous && previous !== entry) entry.tempFiles = previous.tempFiles; // the document may link to them
        cache[filePath] = touch(entry);
        evictOldPhotos();
      }
      return entry;
    });
  }

  function dispose(filePath) {
    cleanupTemps(filePath);
    delete cache[filePath];
  }

  function disposeAll() {
    Object.keys(cache).forEach(dispose);
  }

  /** Delete the preview files of a photo except the newest `keep`. */
  function removeTemps(entry, keep) {
    var fs = getNode('fs');
    while (entry.tempFiles.length > keep) {
      try { fs.unlinkSync(entry.tempFiles.shift()); } catch (e) {}
    }
  }

  function cleanupTemps(filePath) {
    if (cache[filePath] && getNode('fs')) removeTemps(cache[filePath], 0);
  }

  var previewCount = 0;

  /**
   * Render a fast preview PNG for a loaded PlacedItem and return its path. Neutral settings give
   * the path of the photo itself, so the document does not keep a link to a preview.
   */
  function renderPreview(filePath, params) {
    var entry = cache[filePath];
    var fs = getNode('fs'), os = getNode('os'), path = getNode('path');
    if (!entry || !fs || !os || !path) return null;
    try {
      var src = entry.previewSrc;
      var scale = src.width / entry.natW;
      var settings = readSettings(Object.assign({}, params, { pixelScale: scale }));
      if (isNeutral(settings)) return filePath;

      var png = renderPNG(src.data, src.width, src.height, settings, {
        fast: true,
        // Fewer pixels at a lower density: the preview has the same print size as the photo
        pixelsPerMeter: (entry.pixelsPerMeter || PIXELS_PER_METER_AT_72_PPI) * scale
      });
      // Illustrator caches links by path, so every preview gets a name that was never used before
      var name = 'tinta_prev_' + shortHash(filePath) + '_' + Date.now().toString(36) + '_' + (++previewCount) + '.png';
      var outPath = path.join(os.tmpdir(), name);
      fs.writeFileSync(outPath, png);
      entry.tempFiles.push(outPath);
      removeTemps(entry, PREVIEW_FILES_KEPT);
      return outPath;
    } catch (e) {
      reportError('preview of ' + filePath, e);
      return null;
    }
  }

  /** <name>_tinta.png beside the photo, or the first free <name>_tinta_2.png, _3.png, ... */
  function freeOutputPath(filePath) {
    var fs = getNode('fs'), path = getNode('path');
    var base = path.basename(filePath, path.extname(filePath)).replace(/_tinta(_\d+)?$/, '');
    for (var n = 1; ; n++) {
      var candidate = path.join(path.dirname(filePath), base + '_tinta' + (n > 1 ? '_' + n : '') + '.png');
      if (!fs.existsSync(candidate)) return candidate;
    }
  }

  function writeWhole(outPath, data) {
    var fs = getNode('fs');
    var partial = outPath + '.partial';
    try {
      fs.writeFileSync(partial, data);
      fs.renameSync(partial, outPath);
    } catch (e) {
      try { fs.unlinkSync(partial); } catch (ignored) {}
      throw e;
    }
  }

  /**
   * Render the original resolution to a new PNG next to the source file and return its path.
   * Existing files are never replaced: another object or document may link to them.
   */
  function renderFullResCommit(filePath, params) {
    var entry = cache[filePath];
    var fs = getNode('fs');
    if (!entry || !fs || !getNode('path')) return null;
    try {
      var settings = readSettings(Object.assign({}, params, { pixelScale: 1 }));
      if (isNeutral(settings)) return filePath;

      // The same photo placed twice commits to one file
      var key = serializeNativeHeader(settings);
      var last = entry.lastCommit;
      if (last && last.key === key && fs.existsSync(last.path) && fs.statSync(last.path).mtimeMs === last.mtimeMs) return last.path;

      var pixels = readPixels(entry.img, entry.natW, entry.natH);
      var png = renderPNG(pixels.data, entry.natW, entry.natH, settings, {
        fast: false,
        pixelsPerMeter: entry.pixelsPerMeter,
        reuseInput: true
      });
      var outPath = freeOutputPath(filePath);
      writeWhole(outPath, png);
      entry.lastCommit = { key: key, path: outPath, mtimeMs: fs.statSync(outPath).mtimeMs };
      cleanupTemps(filePath);
      return outPath;
    } catch (e) {
      // The preview files stay: the document still links to one of them
      reportError('full-resolution render of ' + filePath, e);
      return null;
    }
  }

  return {
    load: load,
    extractHistogram: extractHistogram,
    gradeImageData: gradeImageData,
    renderPreview: renderPreview,
    renderFullResCommit: renderFullResCommit,
    cleanupTemps: cleanupTemps,
    dispose: dispose,
    disposeAll: disposeAll,
    hasNativeCore: function () { return !!resolveNativeBin(); },
    readPixelsPerMeter: readPixelsPerMeter
  };
});
