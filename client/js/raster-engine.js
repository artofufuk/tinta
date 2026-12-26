/**
 * Tinta - Photoshop-Grade Raster Photo Curves Engine (Node.js + HTML5 Canvas 2D)
 * Grades linked PlacedItem photos directly inside Adobe Illustrator without opening Photoshop:
 *  - Dual-buffer architecture: fast 1200px preview buffer + full-res lossless commit
 *  - True 64-bin RGB + CMYK + Luminance pixel histogram
 *  - Exact 256-entry RGB/CMYK LUTs + Photoshop Luminosity-only blend mode (SetLum + ClipColor)
 *  - Temperature, Tint, Vibrance (with skin-tone guard), Saturation, and CMYK TIL guard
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
  var cache = {}; // keyed by filePath
  var cacheOrder = []; // LRU order (oldest first)
  var nativeBinPath = null;
  var nativeChecked = false;

  function resolveNativeBin() {
    if (nativeChecked) return nativeBinPath;
    nativeChecked = true;
    var fs = getNode('fs');
    var path = getNode('path');
    if (!fs || !path) return null;

    var candidates = [];
    if (typeof __dirname !== 'undefined') {
      candidates.push(path.resolve(__dirname, '../../bin/tinta-core'));
      candidates.push(path.resolve(__dirname, '../../bin/tinta-core.exe'));
    }
    if (typeof window !== 'undefined' && window.__adobe_cep__ && window.__adobe_cep__.getSystemPath) {
      try {
        var extRoot = window.__adobe_cep__.getSystemPath('extension');
        candidates.push(path.join(extRoot, 'bin', 'tinta-core'));
        candidates.push(path.join(extRoot, 'bin', 'tinta-core.exe'));
      } catch (e) {}
    }

    for (var i = 0; i < candidates.length; i++) {
      try {
        if (fs.existsSync(candidates[i])) {
          nativeBinPath = candidates[i];
          return nativeBinPath;
        }
      } catch (e) {}
    }
    return null;
  }

  function serializeNativeHeader(params, TintaMathRef) {
    var mode = params.colorMode || 'RGB';
    var mods = params.levels || null;
    var luts = TintaMathRef.buildChannelLUTs(mode, params.curves, params.interpolation, params.step5, mods);
    var masterF = TintaMathRef.applyToneModifiersToLUT(
      TintaMathRef.buildLUT(params.curves.master, params.interpolation, params.step5),
      mods,
      mode === 'CMYK'
    );
    function fmtLUT(arr) {
      var out = new Array(arr.length);
      for (var i = 0; i < arr.length; i++) out[i] = arr[i].toFixed(4);
      return out.join(',');
    }
    var parts = [
      'mode=' + mode,
      'lum=' + (params.luminosityOnly ? '1' : '0'),
      'bw=' + (params.bw && params.bw.enabled ? '1' : '0'),
      'soft=' + (params.softProofCmyk ? '1' : '0'),
      'autoTil=' + (params.autoClampTil ? '1' : '0'),
      'til=' + (params.til || 400),
      'hue=' + (params.hueShift || 0),
      'temp=' + (params.temp || 0),
      'tint=' + (params.tint || 0),
      'vib=' + (params.vibrance || 0),
      'sat=' + (params.saturation || 0),
      'lutM=' + fmtLUT(masterF)
    ];
    if (mode === 'RGB') {
      parts.push('lut0=' + fmtLUT(luts.r));
      parts.push('lut1=' + fmtLUT(luts.g));
      parts.push('lut2=' + fmtLUT(luts.b));
    } else {
      parts.push('lut0=' + fmtLUT(luts.c));
      parts.push('lut1=' + fmtLUT(luts.m));
      parts.push('lut2=' + fmtLUT(luts.y));
      parts.push('lut3=' + fmtLUT(luts.k));
    }
    if (params.wheels) {
      var w = params.wheels;
      parts.push('wh=' + [w.liftX || 0, w.liftY || 0, w.gammaX || 0, w.gammaY || 0, w.gainX || 0, w.gainY || 0].join(','));
    }
    if (params.grain) {
      var g = params.grain;
      parts.push('gr=' + [g.amount || 0, g.size || 1, g.mono === false ? 0 : 1, g.vignette || 0, g.halation || 0].join(','));
    }
    if (params.gradientMap && params.gradientMap.enabled) {
      var gm = params.gradientMap;
      parts.push('gm=' + [1, gm.reverse ? 1 : 0, gm.mix || 100, gm.c0[0], gm.c0[1], gm.c0[2], gm.c1[0], gm.c1[1], gm.c1[2], gm.c2[0], gm.c2[1], gm.c2[2]].join(','));
    }
    if (params.selectiveColor && params.selectiveColor.active && params.selectiveColor.ranges) {
      parts.push('selOn=1');
      var rng = params.selectiveColor.ranges;
      var keys = Object.keys(rng);
      for (var k = 0; k < keys.length; k++) {
        var r = rng[keys[k]];
        if (r && (r.c || r.m || r.y || r.k)) {
          parts.push('sel_' + keys[k] + '=' + [r.c || 0, r.m || 0, r.y || 0, r.k || 0].join(','));
        }
      }
    }
    return parts.join(';') + '\n';
  }

  function tryGradeNative(src, dst, params, TintaMathRef) {
    var bin = resolveNativeBin();
    var cp = getNode('child_process');
    if (!bin || !cp || !src.width || !src.height) return false;
    // Skip native process spawn overhead for tiny test buffers (< 4096 px)
    if (src.width * src.height < 4096) return false;
    try {
      var headerBuf = Buffer.from(serializeNativeHeader(params, TintaMathRef), 'utf8');
      var pxBuf = Buffer.from(src.data.buffer, src.data.byteOffset, src.data.byteLength);
      var input = Buffer.concat([headerBuf, pxBuf]);
      var out = cp.execFileSync(bin, ['grade-rgba', String(src.width), String(src.height)], {
        input: input,
        maxBuffer: src.data.byteLength + 1024 * 1024
      });
      if (out && out.length === dst.data.length) {
        dst.data.set(out);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function evictIfNeeded() {
    while (cacheOrder.length > MAX_CACHED_PHOTOS) {
      var oldest = cacheOrder.shift();
      dispose(oldest);
    }
  }

  function dispose(filePath) {
    var entry = cache[filePath];
    if (!entry) return;
    cleanupTemps(filePath);
    if (entry.previewCanvas) {
      entry.previewCanvas.width = 0;
      entry.previewCanvas.height = 0;
    }
    delete cache[filePath];
    cacheOrder = cacheOrder.filter(function (p) { return p !== filePath; });
  }

  function disposeAll() {
    var keys = Object.keys(cache);
    for (var i = 0; i < keys.length; i++) dispose(keys[i]);
  }

  function getNode(mod) {
    try {
      var req = (typeof window !== 'undefined' && (window.cep_node ? window.cep_node.require : window.require)) ||
        (typeof require === 'function' ? require : null);
      return req ? req(mod) : null;
    } catch (e) {
      return null;
    }
  }

  function sniffMime(buf) {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
    if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return 'image/webp';
    return null;
  }

  function clampByte(v) {
    return v < 0 ? 0 : v > 255 ? 255 : (v + 0.5) | 0;
  }

  function shortHash(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  /**
   * Load a linked image file from disk into a fast 1200px preview ImageData buffer + cached Image.
   */
  function load(filePath) {
    var fs = getNode('fs');
    if (!fs || !filePath) return Promise.resolve(null);

    try {
      var stat = fs.statSync(filePath);
      var existing = cache[filePath];
      if (existing && existing.mtimeMs === stat.mtimeMs) {
        return Promise.resolve(existing);
      }

      var buf = fs.readFileSync(filePath);
      var mime = sniffMime(buf);
      if (!mime) return Promise.resolve(null);

      var blob = new Blob([buf], { type: mime });
      var url = URL.createObjectURL(blob);

      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          URL.revokeObjectURL(url);
          var natW = img.naturalWidth || img.width;
          var natH = img.naturalHeight || img.height;
          var scale = Math.min(1, PREVIEW_MAX_DIM / Math.max(natW, natH));
          var pw = Math.max(1, Math.round(natW * scale));
          var ph = Math.max(1, Math.round(natH * scale));

          var pCanvas = document.createElement('canvas');
          pCanvas.width = pw;
          pCanvas.height = ph;
          var pCtx = pCanvas.getContext('2d', { willReadFrequently: true });
          pCtx.drawImage(img, 0, 0, pw, ph);

          var pSrc = pCtx.getImageData(0, 0, pw, ph);
          var pDst = pCtx.createImageData(pw, ph);

          var entry = {
            filePath: filePath,
            mtimeMs: stat.mtimeMs,
            img: img,
            natW: natW,
            natH: natH,
            previewW: pw,
            previewH: ph,
            previewSrc: pSrc,
            previewDst: pDst,
            previewCanvas: pCanvas,
            previewCtx: pCtx,
            tempFiles: [],
            seq: 0,
            histogram: extractHistogram(pSrc)
          };
          cache[filePath] = entry;
          cacheOrder = cacheOrder.filter(function (p) { return p !== filePath; });
          cacheOrder.push(filePath);
          evictIfNeeded();
          resolve(entry);
        };
        img.onerror = function () {
          URL.revokeObjectURL(url);
          resolve(null);
        };
        img.src = url;
      });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  /**
   * Extract a true 64-bin RGB + CMYK + Luminance histogram from pixel ImageData.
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
    var pxCount = data.length >> 2;
    var stride = pxCount > 400000 ? 8 : 4;

    for (var i = 0; i < data.length; i += stride) {
      if (data[i + 3] === 0) continue;
      var r = data[i];
      var g = data[i + 1];
      var b = data[i + 2];

      h.r[r >> 2]++;
      h.g[g >> 2]++;
      h.b[b >> 2]++;

      var lum = (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.5) | 0;
      h.master[lum >> 2]++;

      var rn = r / 255, gn = g / 255, bn = b / 255;
      var k = 1 - Math.max(rn, gn, bn);
      var inv = k < 0.999 ? 1 / (1 - k) : 0;
      var c = (1 - rn - k) * inv;
      var m = (1 - gn - k) * inv;
      var y = (1 - bn - k) * inv;

      h.c[Math.min(63, (c * 63 + 0.5) | 0)]++;
      h.m[Math.min(63, (m * 63 + 0.5) | 0)]++;
      h.y[Math.min(63, (y * 63 + 0.5) | 0)]++;
      h.k[Math.min(63, (k * 63 + 0.5) | 0)]++;
    }

    return h;
  }

  function hslToRgbUnit(hDeg) {
    var h = (((hDeg % 360) + 360) % 360) / 60;
    var x = 1 - Math.abs((h % 2) - 1);
    if (h < 1) return [1, x, 0];
    if (h < 2) return [x, 1, 0];
    if (h < 3) return [0, 1, x];
    if (h < 4) return [0, x, 1];
    if (h < 5) return [x, 0, 1];
    return [1, 0, x];
  }

  /**
   * Grade an ImageData buffer in-place (src -> dst) with Photoshop-exact pixel math:
   *  - Tone Curves + Levels (Black/Gamma/White) + Shadows/Highlights
   *  - Luminosity-only blend mode (SetLum + ClipColor)
   *  - Temperature, Tint, Vibrance (skin-guarded), Saturation
   *  - True B&W Channel Mixer
   *  - Split-Toning (Shadows Hue/Sat + Highlights Hue/Sat + Balance)
   *  - CMYK Soft-Proof Gamut Simulation
   *  - Organic Midtone-Masked Film Grain (Mono or Chromatic, Size 1-3) + Optical Vignette
   */
  function gradeImageData(src, dst, params) {
    var TintaMathRef = (typeof window !== 'undefined' && window.TintaMath) ||
      (typeof require === 'function' ? require('./curve-math.js') : null);
    if (!TintaMathRef) return;

    // Route large pixel buffers through native C++20 -O3 engine when available
    if (tryGradeNative(src, dst, params, TintaMathRef)) {
      return;
    }

    var mode = params.colorMode || 'RGB';
    var mods = params.levels || null;
    var luts = TintaMathRef.buildChannelLUTs(mode, params.curves, params.interpolation, params.step5, mods);
    var masterF = TintaMathRef.applyToneModifiersToLUT(
      TintaMathRef.buildLUT(params.curves.master, params.interpolation, params.step5),
      mods,
      mode === 'CMYK'
    );

    var lutR = null, lutG = null, lutB = null;
    var lutC = null, lutM = null, lutY = null, lutK = null;
    var masterU8 = new Uint8Array(256);
    for (var m = 0; m < 256; m++) masterU8[m] = Math.round(masterF[m] * 255);

    if (mode === 'RGB') {
      lutR = new Uint8Array(256);
      lutG = new Uint8Array(256);
      lutB = new Uint8Array(256);
      for (var i = 0; i < 256; i++) {
        lutR[i] = Math.round(luts.r[i] * 255);
        lutG[i] = Math.round(luts.g[i] * 255);
        lutB[i] = Math.round(luts.b[i] * 255);
      }
    } else {
      lutC = new Float32Array(luts.c);
      lutM = new Float32Array(luts.m);
      lutY = new Float32Array(luts.y);
      lutK = new Float32Array(luts.k);
    }

    var lumOnly = !!params.luminosityOnly;
    var temp = (params.temp || 0) / 100;
    var tint = (params.tint || 0) / 100;
    var vib = (params.vibrance || 0) / 100;
    var sat = (params.saturation || 0) / 100;
    var hasTempTint = Math.abs(temp) > 1e-4 || Math.abs(tint) > 1e-4;
    var hasVibSat = Math.abs(vib) > 1e-4 || Math.abs(sat) > 1e-4;
    var til = (params.til && params.autoClampTil && params.til < 400) ? params.til / 100 : 0;

    // Hue Rotation matrix (Rodrigues rotation around (1,1,1) luminance axis)
    var hueDeg = params.hueShift || 0;
    var hasHue = Math.abs(hueDeg) > 0.5;
    var h00 = 1, h01 = 0, h02 = 0, h10 = 0, h11 = 1, h12 = 0, h20 = 0, h21 = 0, h22 = 1;
    if (hasHue) {
      var rad = hueDeg * Math.PI / 180;
      var cosA = Math.cos(rad), sinA = Math.sin(rad), sq3 = 1 / Math.sqrt(3);
      var k1 = (1 - cosA) / 3;
      h00 = cosA + k1; h01 = k1 - sq3 * sinA; h02 = k1 + sq3 * sinA;
      h10 = k1 + sq3 * sinA; h11 = cosA + k1; h12 = k1 - sq3 * sinA;
      h20 = k1 - sq3 * sinA; h21 = k1 + sq3 * sinA; h22 = cosA + k1;
    }

    // B&W mixer
    var bwOn = !!(params.bw && params.bw.enabled);
    var bwR = bwOn ? (params.bw.r !== undefined ? params.bw.r : 0.30) : 0.30;
    var bwG = bwOn ? (params.bw.g !== undefined ? params.bw.g : 0.59) : 0.59;
    var bwB = bwOn ? (params.bw.b !== undefined ? params.bw.b : 0.11) : 0.11;
    var bwSum = bwR + bwG + bwB;
    if (bwSum > 1e-4) { bwR /= bwSum; bwG /= bwSum; bwB /= bwSum; }

    // Split-Toning
    var sp = params.splitTone || null;
    var hasSplit = !!(sp && sp.enabled && (sp.shadowSat > 0 || sp.highlightSat > 0));
    var shRgb = hasSplit ? hslToRgbUnit(sp.shadowHue || 210) : null;
    var hiRgb = hasSplit ? hslToRgbUnit(sp.highlightHue || 40) : null;
    var shAmt = hasSplit ? (sp.shadowSat || 0) / 100 : 0;
    var hiAmt = hasSplit ? (sp.highlightSat || 0) / 100 : 0;
    var spBal = hasSplit ? ((sp.balance || 0) / 200) : 0; // -0.5..+0.5

    // Photoshop-Exact Selective Color (9 ranges)
    var selCol = params.selectiveColor || null;
    var hasSelCol = !!(selCol && selCol.active && selCol.ranges);

    // True Gradient Map (Duotone / Tritone)
    var gm = params.gradientMap || null;
    var hasGm = !!(gm && gm.enabled && gm.mix > 0 && gm.c0 && gm.c1 && gm.c2);
    var gmMix = hasGm ? Math.max(0, Math.min(1, gm.mix / 100)) : 0;

    // CMYK Soft-Proof Gamut compression
    var softProof = !!params.softProofCmyk;

    // 3-Way DaVinci-Style Lift / Gamma / Gain Color Wheels (dx, dy in [-1, 1] -> RGB vector)
    var wh = params.wheels || null;
    var hasWheels = !!(wh && (
      Math.abs(wh.liftX || 0) > 0.01 || Math.abs(wh.liftY || 0) > 0.01 ||
      Math.abs(wh.gammaX || 0) > 0.01 || Math.abs(wh.gammaY || 0) > 0.01 ||
      Math.abs(wh.gainX || 0) > 0.01 || Math.abs(wh.gainY || 0) > 0.01
    ));
    function wheelVec(x, y) {
      // Polar wheel: angle -> RGB hue, radius -> strength
      var rad = Math.min(1, Math.hypot(x || 0, y || 0));
      if (rad < 0.01) return [0, 0, 0];
      var deg = (Math.atan2(-(y || 0), x || 0) * 180 / Math.PI + 360) % 360;
      var rgb = hslToRgbUnit(deg);
      var avg = (rgb[0] + rgb[1] + rgb[2]) / 3;
      return [(rgb[0] - avg) * rad, (rgb[1] - avg) * rad, (rgb[2] - avg) * rad];
    }
    var wLift = hasWheels ? wheelVec(wh.liftX, wh.liftY) : null;
    var wGamma = hasWheels ? wheelVec(wh.gammaX, wh.gammaY) : null;
    var wGain = hasWheels ? wheelVec(wh.gainX, wh.gainY) : null;

    // Analog Film Halation (warm red-orange glow on highlights > 75% luminance)
    var halationAmt = (params.grain && params.grain.halation > 0) ? (params.grain.halation / 100) : 0;

    // Film Grain & Vignette
    var gr = params.grain || null;
    var grainAmt = (gr && gr.amount > 0) ? (gr.amount / 100) * 52 : 0;
    var grainSize = (gr && gr.size >= 2) ? (gr.size >= 3 ? 3 : 2) : 1;
    var grainMono = !(gr && gr.mono === false);
    var vigAmt = (gr && gr.vignette) ? (gr.vignette / 100) : 0;
    var hasVig = Math.abs(vigAmt) > 1e-4;

    var wImg = src.width || 0;
    var hImg = src.height || 0;
    var cx = wImg * 0.5;
    var cy = hImg * 0.5;
    var maxDist2 = (cx * cx + cy * cy) || 1;

    var s = src.data;
    var d = dst.data;
    var len = s.length;

    for (var p = 0; p < len; p += 4) {
      var a = s[p + 3];
      d[p + 3] = a;
      if (a === 0) {
        d[p] = s[p]; d[p + 1] = s[p + 1]; d[p + 2] = s[p + 2];
        continue;
      }

      var r = s[p], g = s[p + 1], b = s[p + 2];

      // 1. Tone Curves (+ Levels & Shadows/Highlights baked into LUT)
      if (lumOnly) {
        var y0 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var y1 = (mode === 'CMYK') ? 255 - masterU8[clampByte(255 - y0)] : masterU8[clampByte(y0)];
        var delta = y1 - y0;
        r += delta; g += delta; b += delta;
        var minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (minC < 0 && y1 > minC) {
          var scLo = y1 / (y1 - minC);
          r = y1 + (r - y1) * scLo; g = y1 + (g - y1) * scLo; b = y1 + (b - y1) * scLo;
        }
        if (maxC > 255 && maxC > y1) {
          var scHi = (255 - y1) / (maxC - y1);
          r = y1 + (r - y1) * scHi; g = y1 + (g - y1) * scHi; b = y1 + (b - y1) * scHi;
        }
      } else if (mode === 'RGB') {
        r = lutR[r]; g = lutG[g]; b = lutB[b];
      } else {
        var rn = r / 255, gn = g / 255, bn = b / 255;
        var kIn = 1 - (rn > gn ? (rn > bn ? rn : bn) : (gn > bn ? gn : bn));
        var inv = kIn < 0.999 ? 1 / (1 - kIn) : 0;
        var cOut = lutC[clampByte((1 - rn - kIn) * inv * 255)];
        var mOut = lutM[clampByte((1 - gn - kIn) * inv * 255)];
        var yOut = lutY[clampByte((1 - bn - kIn) * inv * 255)];
        var kOut = lutK[clampByte(kIn * 255)];
        if (til > 0) {
          var sum = cOut + mOut + yOut + kOut;
          if (sum > til) {
            var cmySum = cOut + mOut + yOut;
            var bud = Math.max(0, til - kOut);
            if (cmySum > 1e-4) {
              var sc = bud / cmySum;
              cOut *= sc; mOut *= sc; yOut *= sc;
            }
          }
        }
        var kInv = 1 - kOut;
        r = 255 * (1 - cOut) * kInv;
        g = 255 * (1 - mOut) * kInv;
        b = 255 * (1 - yOut) * kInv;
      }

      // 2. Temperature & Tint
      if (hasTempTint) {
        var yl = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        var wt = 1 - (2 * yl - 1) * (2 * yl - 1);
        r += (temp * 36 + tint * 14) * wt;
        g += (-tint * 28) * wt;
        b += (-temp * 36 + tint * 14) * wt;
      }

      // 3. Vibrance & Saturation
      if (hasVibSat) {
        var luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var curSat = mx > 0 ? (mx - mn) / mx : 0;
        var skinGuard = (r > g && g > b) ? 0.65 : 1.0;
        var factor = 1 + sat + vib * (1 - curSat) * skinGuard;
        r = luma + (r - luma) * factor;
        g = luma + (g - luma) * factor;
        b = luma + (b - luma) * factor;
      }

      // 3b. Hue Rotation (-180..+180 deg)
      if (hasHue) {
        var hr = h00 * r + h01 * g + h02 * b;
        var hg = h10 * r + h11 * g + h12 * b;
        var hb = h20 * r + h21 * g + h22 * b;
        r = hr; g = hg; b = hb;
      }

      // 4. True B&W Channel Mixer
      if (bwOn) {
        var gray = r * bwR + g * bwG + b * bwB;
        r = gray; g = gray; b = gray;
      }

      // 5. Split-Toning (Shadows / Highlights independent tinting)
      if (hasSplit) {
        var ln = Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255));
        var pivot = Math.max(0.15, Math.min(0.85, 0.5 - spBal));
        var shMask = ln < pivot ? (1 - ln / pivot) * (1 - ln / pivot) : 0;
        var hiMask = ln > pivot ? ((ln - pivot) / (1 - pivot)) * ((ln - pivot) / (1 - pivot)) : 0;
        if (shMask > 0 && shAmt > 0) {
          var sm = shMask * shAmt * 0.42;
          r = r * (1 - sm) + (shRgb[0] * 255) * sm;
          g = g * (1 - sm) + (shRgb[1] * 255) * sm;
          b = b * (1 - sm) + (shRgb[2] * 255) * sm;
        }
        if (hiMask > 0 && hiAmt > 0) {
          var hm = hiMask * hiAmt * 0.42;
          r = r * (1 - hm) + (hiRgb[0] * 255) * hm;
          g = g * (1 - hm) + (hiRgb[1] * 255) * hm;
          b = b * (1 - hm) + (hiRgb[2] * 255) * hm;
        }
      }

      // 5b. 3-Way DaVinci Lift / Gamma / Gain Color Wheels
      if (hasWheels) {
        var lw = Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255));
        var mLift = (1 - lw) * (1 - lw) * 85;
        var mGamma = 4 * lw * (1 - lw) * 75;
        var mGain = lw * lw * 85;
        r += wLift[0] * mLift + wGamma[0] * mGamma + wGain[0] * mGain;
        g += wLift[1] * mLift + wGamma[1] * mGamma + wGain[1] * mGain;
        b += wLift[2] * mLift + wGamma[2] * mGamma + wGain[2] * mGain;
      }

      // 5c. Analog Film Halation (warm red-amber halation glow on bright highlights)
      if (halationAmt > 0) {
        var lh = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (lh > 0.68) {
          var hStr = ((lh - 0.68) / 0.32) * halationAmt;
          r += hStr * 48;
          g += hStr * 14;
          b -= hStr * 18;
        }
      }

      // 5d. Photoshop-Exact Selective Color (9 ranges: reds..blacks)
      if (hasSelCol) {
        var sr0 = r / 255, sg0 = g / 255, sb0 = b / 255;
        var mxS = sr0 > sg0 ? (sr0 > sb0 ? sr0 : sb0) : (sg0 > sb0 ? sg0 : sb0);
        var mnS = sr0 < sg0 ? (sr0 < sb0 ? sr0 : sb0) : (sg0 < sb0 ? sg0 : sb0);
        var rng = selCol.ranges;
        var dC = 0, dM = 0, dY = 0, dK = 0;
        var wR = sr0 - (sg0 > sb0 ? sg0 : sb0);
        if (wR > 0 && rng.reds) { dC += rng.reds.c * wR; dM += rng.reds.m * wR; dY += rng.reds.y * wR; dK += rng.reds.k * wR; }
        var wY = (sr0 < sg0 ? sr0 : sg0) - sb0;
        if (wY > 0 && rng.yellows) { dC += rng.yellows.c * wY; dM += rng.yellows.m * wY; dY += rng.yellows.y * wY; dK += rng.yellows.k * wY; }
        var wG = sg0 - (sr0 > sb0 ? sr0 : sb0);
        if (wG > 0 && rng.greens) { dC += rng.greens.c * wG; dM += rng.greens.m * wG; dY += rng.greens.y * wG; dK += rng.greens.k * wG; }
        var wC = (sg0 < sb0 ? sg0 : sb0) - sr0;
        if (wC > 0 && rng.cyans) { dC += rng.cyans.c * wC; dM += rng.cyans.m * wC; dY += rng.cyans.y * wC; dK += rng.cyans.k * wC; }
        var wB = sb0 - (sr0 > sg0 ? sr0 : sg0);
        if (wB > 0 && rng.blues) { dC += rng.blues.c * wB; dM += rng.blues.m * wB; dY += rng.blues.y * wB; dK += rng.blues.k * wB; }
        var wM = (sr0 < sb0 ? sr0 : sb0) - sg0;
        if (wM > 0 && rng.magentas) { dC += rng.magentas.c * wM; dM += rng.magentas.m * wM; dY += rng.magentas.y * wM; dK += rng.magentas.k * wM; }
        if (mnS > 0 && rng.whites) { dC += rng.whites.c * mnS; dM += rng.whites.m * mnS; dY += rng.whites.y * mnS; dK += rng.whites.k * mnS; }
        var wBk = 1 - mxS;
        if (wBk > 0 && rng.blacks) { dC += rng.blacks.c * wBk; dM += rng.blacks.m * wBk; dY += rng.blacks.y * wBk; dK += rng.blacks.k * wBk; }
        var wN = 1 - (Math.abs(mxS - 0.5) + Math.abs(mnS - 0.5));
        if (wN > 0 && rng.neutrals) { dC += rng.neutrals.c * wN; dM += rng.neutrals.m * wN; dY += rng.neutrals.y * wN; dK += rng.neutrals.k * wN; }
        if (dC !== 0 || dM !== 0 || dY !== 0 || dK !== 0) {
          r -= (dC + dK) * 2.55;
          g -= (dM + dK) * 2.55;
          b -= (dY + dK) * 2.55;
        }
      }

      // 5e. True Gradient Map (Duotone / Tritone)
      if (hasGm) {
        var lGm = Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255));
        if (gm.reverse) lGm = 1 - lGm;
        var mr, mg, mb;
        if (lGm < 0.5) {
          var t1 = lGm * 2;
          mr = gm.c0[0] + (gm.c1[0] - gm.c0[0]) * t1;
          mg = gm.c0[1] + (gm.c1[1] - gm.c0[1]) * t1;
          mb = gm.c0[2] + (gm.c1[2] - gm.c0[2]) * t1;
        } else {
          var t2 = (lGm - 0.5) * 2;
          mr = gm.c1[0] + (gm.c2[0] - gm.c1[0]) * t2;
          mg = gm.c1[1] + (gm.c2[1] - gm.c1[1]) * t2;
          mb = gm.c1[2] + (gm.c2[2] - gm.c1[2]) * t2;
        }
        r = r * (1 - gmMix) + mr * gmMix;
        g = g * (1 - gmMix) + mg * gmMix;
        b = b * (1 - gmMix) + mb * gmMix;
      }

      // 6. CMYK Press Soft-Proof Gamut Simulation (tames unprintable RGB neons + paper black floor)
      if (softProof) {
        var lSp = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        // Pull back out-of-gamut electric blues/greens and add realistic press paper/ink floor
        r = 12 + (lSp + (r - lSp) * 0.86) * 0.93;
        g = 12 + (lSp + (g - lSp) * 0.82) * 0.93;
        b = 14 + (lSp + (b - lSp) * 0.78) * 0.91;
      }

      // 7. Optical Vignette & Midtone-Masked Analog Film Grain
      if ((hasVig || grainAmt > 0) && wImg > 0) {
        var pxIdx = p >> 2;
        var px = pxIdx % wImg;
        var py = (pxIdx / wImg) | 0;

        if (hasVig) {
          var dx = px - cx;
          var dy = py - cy;
          var distNorm = (dx * dx + dy * dy) / maxDist2; // 0 center -> 1 corners
          var vFactor = 1 + vigAmt * 0.65 * distNorm * distNorm;
          r *= vFactor; g *= vFactor; b *= vFactor;
        }

        if (grainAmt > 0) {
          var gx = grainSize > 1 ? (px / grainSize) | 0 : px;
          var gy = grainSize > 1 ? (py / grainSize) | 0 : py;
          // Fast deterministic integer hash -> [-1, 1]
          var seed = (gx * 374761393 + gy * 668265263) ^ 0x5bf03635;
          seed = Math.imul(seed ^ (seed >>> 13), 1274126177);
          var n1 = ((seed ^ (seed >>> 16)) >>> 0) / 2147483648 - 1;
          // Midtone bell mask: authentic film grain peaks in midtones, gentle in pure black/white
          var lg = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          var gMask = 0.35 + 0.65 * (1 - (2 * lg - 1) * (2 * lg - 1));
          var amp = grainAmt * gMask;
          if (grainMono) {
            var gnVal = n1 * amp;
            r += gnVal; g += gnVal; b += gnVal;
          } else {
            var s2 = Math.imul(seed ^ 0x27d4eb2d, 1597334677);
            var n2 = ((s2 ^ (s2 >>> 15)) >>> 0) / 2147483648 - 1;
            var s3 = Math.imul(s2 ^ 0x165667b1, 2246822519);
            var n3 = ((s3 ^ (s3 >>> 16)) >>> 0) / 2147483648 - 1;
            r += n1 * amp;
            g += n2 * amp;
            b += n3 * amp;
          }
        }
      }

      d[p] = clampByte(r);
      d[p + 1] = clampByte(g);
      d[p + 2] = clampByte(b);
    }
  }

  function writeCanvasPNG(canvas, outPath) {
    var fs = getNode('fs');
    if (!fs) return false;
    var dataUrl = canvas.toDataURL('image/png');
    var buf = Buffer.from(dataUrl.slice(22), 'base64');
    fs.writeFileSync(outPath, buf);
    return true;
  }

  /**
   * Render fast preview temp PNG for a loaded PlacedItem and return its path.
   */
  function renderPreview(filePath, params) {
    var entry = cache[filePath];
    var os = getNode('os');
    var path = getNode('path');
    var fs = getNode('fs');
    if (!entry || !os || !path || !fs) return null;

    gradeImageData(entry.previewSrc, entry.previewDst, params);
    entry.previewCtx.putImageData(entry.previewDst, 0, 0);

    entry.seq = (entry.seq + 1) % 10000;
    var outPath = path.join(os.tmpdir(), 'tinta_prev_' + shortHash(filePath) + '_' + entry.seq + '.png');
    if (!writeCanvasPNG(entry.previewCanvas, outPath)) return null;

    entry.tempFiles.push(outPath);
    // Keep only the latest 2 temp files so Illustrator never reads a deleted file
    while (entry.tempFiles.length > 2) {
      var old = entry.tempFiles.shift();
      try { fs.unlinkSync(old); } catch (e) {}
    }
    return outPath;
  }

  /**
   * Render FULL original resolution lossless PNG next to source file (<name>_tinta.png).
   */
  function renderFullResCommit(filePath, params) {
    var entry = cache[filePath];
    var path = getNode('path');
    if (!entry || !path) return null;

    var fullCanvas = document.createElement('canvas');
    fullCanvas.width = entry.natW;
    fullCanvas.height = entry.natH;
    var fCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
    fCtx.drawImage(entry.img, 0, 0, entry.natW, entry.natH);

    var src = fCtx.getImageData(0, 0, entry.natW, entry.natH);
    var dst = fCtx.createImageData(entry.natW, entry.natH);
    gradeImageData(src, dst, params);
    fCtx.putImageData(dst, 0, 0);

    var dir = path.dirname(filePath);
    var ext = path.extname(filePath);
    var base = path.basename(filePath, ext).replace(/_tinta$/, '');
    var outPath = path.join(dir, base + '_tinta.png');

    var ok = writeCanvasPNG(fullCanvas, outPath);
    fullCanvas.width = 0;
    fullCanvas.height = 0;
    cleanupTemps(filePath);
    return ok ? outPath : null;
  }

  function cleanupTemps(filePath) {
    var fs = getNode('fs');
    var entry = cache[filePath];
    if (!entry || !fs) return;
    while (entry.tempFiles.length > 0) {
      var old = entry.tempFiles.shift();
      try { fs.unlinkSync(old); } catch (e) {}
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
    hasNativeCore: function () { return !!resolveNativeBin(); }
  };
});
