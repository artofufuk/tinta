/**
 * Tinta - Curve Math & Color Engine
 * Fritsch-Carlson Monotone Cubic Hermite Spline, Linear Polyline,
 * 256-entry LUT generation, Composite+Channel chaining, Auto-Contrast, and Presets.
 */
(function (root, factory) {
  var api = factory();
  if (typeof window !== 'undefined') {
    window.TintaMath = api;
  } else if (root) {
    root.TintaMath = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var LUT_SIZE = 256;

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function clonePoints(pts) {
    return pts.map(function (p) {
      return { x: p.x, y: p.y };
    });
  }

  function defaultPoints() {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 1 }
    ];
  }

  /**
   * Sort control points by x and ensure strictly increasing x for spline stability.
   */
  function normalizePoints(points) {
    if (!points || points.length === 0) return defaultPoints();
    var sorted = clonePoints(points)
      .map(function (p) {
        return { x: clamp(Number(p.x) || 0, 0, 1), y: clamp(Number(p.y) || 0, 0, 1) };
      })
      .sort(function (a, b) {
        return a.x - b.x;
      });

    if (sorted.length === 1) {
      return [
        { x: 0, y: sorted[0].y },
        { x: 1, y: sorted[0].y }
      ];
    }

    // Deduplicate near-identical x values (keep latest/average cleanly)
    var deduped = [sorted[0]];
    for (var i = 1; i < sorted.length; i++) {
      var prev = deduped[deduped.length - 1];
      if (sorted[i].x - prev.x < 1e-4) {
        prev.y = sorted[i].y;
      } else {
        deduped.push(sorted[i]);
      }
    }
    return deduped;
  }

  /**
   * Precompute Fritsch-Carlson monotone cubic Hermite tangents for control points.
   */
  function computeMonotoneTangents(pts) {
    var n = pts.length;
    var dx = new Array(n - 1);
    var dy = new Array(n - 1);
    var m = new Array(n - 1);

    for (var i = 0; i < n - 1; i++) {
      dx[i] = pts[i + 1].x - pts[i].x;
      dy[i] = pts[i + 1].y - pts[i].y;
      m[i] = dx[i] > 0 ? dy[i] / dx[i] : 0;
    }

    var tangents = new Array(n);
    tangents[0] = m[0];
    tangents[n - 1] = m[n - 2];

    for (var j = 1; j < n - 1; j++) {
      if (m[j - 1] * m[j] <= 0) {
        tangents[j] = 0;
      } else {
        // Weighted harmonic mean for uneven spacing
        var w1 = 2 * dx[j] + dx[j - 1];
        var w2 = dx[j] + 2 * dx[j - 1];
        tangents[j] = (w1 + w2) / (w1 / m[j - 1] + w2 / m[j]);
      }
    }

    // Fritsch-Carlson overshoot guard
    for (var k = 0; k < n - 1; k++) {
      if (Math.abs(m[k]) < 1e-6) {
        tangents[k] = 0;
        tangents[k + 1] = 0;
      } else {
        var alpha = tangents[k] / m[k];
        var beta = tangents[k + 1] / m[k];
        var hyp = alpha * alpha + beta * beta;
        if (hyp > 9) {
          var tau = 3 / Math.sqrt(hyp);
          tangents[k] = tau * alpha * m[k];
          tangents[k + 1] = tau * beta * m[k];
        }
      }
    }

    return tangents;
  }

  /**
   * Build an evaluator function f(x) -> y in [0, 1].
   * @param {Array<{x:number,y:number}>} rawPoints
   * @param {'smooth'|'linear'} mode
   */
  function createEvaluator(rawPoints, mode) {
    var pts = normalizePoints(rawPoints);
    var n = pts.length;
    var first = pts[0];
    var last = pts[n - 1];
    var isSmooth = mode !== 'linear' && n >= 3;
    var tangents = isSmooth ? computeMonotoneTangents(pts) : null;

    return function evaluate(x) {
      if (x <= first.x) return clamp(first.y, 0, 1);
      if (x >= last.x) return clamp(last.y, 0, 1);

      // Binary search for segment [lo, lo + 1]
      var lo = 0;
      var hi = n - 1;
      while (hi - lo > 1) {
        var mid = (lo + hi) >> 1;
        if (pts[mid].x <= x) lo = mid;
        else hi = mid;
      }

      var p0 = pts[lo];
      var p1 = pts[lo + 1];
      var h = p1.x - p0.x;
      if (h <= 1e-6) return clamp(p0.y, 0, 1);

      var t = (x - p0.x) / h;

      if (!isSmooth) {
        return clamp(p0.y + t * (p1.y - p0.y), 0, 1);
      }

      var t2 = t * t;
      var t3 = t2 * t;
      var h00 = 2 * t3 - 3 * t2 + 1;
      var h10 = t3 - 2 * t2 + t;
      var h01 = -2 * t3 + 3 * t2;
      var h11 = t3 - t2;

      var y =
        h00 * p0.y +
        h10 * h * tangents[lo] +
        h01 * p1.y +
        h11 * h * tangents[lo + 1];

      return clamp(y, 0, 1);
    };
  }

  /**
   * Quantize a normalized [0, 1] value to clean 5% print increments (0%, 5%, ..., 100%).
   */
  function quantize5(v) {
    return clamp(Math.round(v * 20) / 20, 0, 1);
  }

  /**
   * Build a 256-entry normalized [0, 1] Lookup Table for a single curve.
   * @param {Array<{x:number,y:number}>} points
   * @param {'smooth'|'linear'} mode
   * @param {boolean} [step5] - Quantize output values to 5% staircase steps
   */
  function buildLUT(points, mode, step5) {
    var evalFn = createEvaluator(points, mode);
    var lut = new Array(LUT_SIZE);
    for (var i = 0; i < LUT_SIZE; i++) {
      var val = evalFn(i / (LUT_SIZE - 1));
      lut[i] = step5 ? quantize5(val) : val;
    }
    return lut;
  }

  /**
   * Compose channel LUT followed by master/composite LUT: out = master(channel(x))
   */
  function composeLUTs(channelLUT, masterLUT, step5) {
    var out = new Array(LUT_SIZE);
    for (var i = 0; i < LUT_SIZE; i++) {
      var cVal = channelLUT[i];
      var scaled = cVal * (LUT_SIZE - 1);
      var idx0 = Math.floor(scaled);
      var idx1 = Math.min(LUT_SIZE - 1, idx0 + 1);
      var frac = scaled - idx0;
      var val = masterLUT[idx0] * (1 - frac) + masterLUT[idx1] * frac;
      out[i] = step5 ? quantize5(val) : val;
    }
    return out;
  }

  /**
   * Apply Levels (blackIn, gamma, whiteIn) and Shadows/Highlights recovery to a normalized [0,1] LUT.
   */
  function applyToneModifiersToLUT(lut, mods, isCMYK) {
    if (!mods) return lut;
    var bIn = clamp((mods.blackIn || 0) / 100, 0, 0.9);
    var wIn = clamp(1 - (mods.whiteIn || 0) / 100, bIn + 0.05, 1);
    var gamma = clamp(mods.gamma || 1, 0.2, 3.0);
    var sh = clamp((mods.shadows || 0) / 100, -1, 1);
    var hi = clamp((mods.highlights || 0) / 100, -1, 1);

    var hasLevels = bIn > 1e-4 || wIn < 1 - 1e-4 || Math.abs(gamma - 1) > 1e-4;
    var hasSH = Math.abs(sh) > 1e-4 || Math.abs(hi) > 1e-4;
    if (!hasLevels && !hasSH) return lut;

    var out = new Array(lut.length);
    for (var i = 0; i < lut.length; i++) {
      // Work in luminance space (0=dark, 1=light) so Levels/Shadows/Highlights feel identical in CMYK & RGB
      var lum = isCMYK ? 1 - lut[i] : lut[i];
      if (hasLevels) {
        lum = clamp((lum - bIn) / (wIn - bIn), 0, 1);
        lum = Math.pow(lum, 1 / gamma);
      }
      if (hasSH) {
        // Smooth shadow mask peaks near darks, highlight mask peaks near lights
        var shW = Math.pow(1 - lum, 2) * lum * 4;
        var hiW = Math.pow(lum, 2) * (1 - lum) * 4;
        lum = clamp(lum + sh * 0.32 * shW + hi * 0.32 * hiW, 0, 1);
      }
      out[i] = isCMYK ? 1 - lum : lum;
    }
    return out;
  }

  /**
   * Build final per-channel LUTs (0..1 floats) for RGB or CMYK.
   * @param {'CMYK'|'RGB'} colorMode
   * @param {Object<string, Array<{x:number,y:number}>>} curves
   * @param {'smooth'|'linear'} interpolation
   * @param {boolean} [step5]
   * @param {Object} [mods] - Optional Levels & Shadows/Highlights modifiers
   */
  function buildChannelLUTs(colorMode, curves, interpolation, step5, mods) {
    var q = !!step5;
    if (colorMode === 'RGB') {
      var masterRGB = applyToneModifiersToLUT(
        buildLUT(curves.master || defaultPoints(), interpolation, false),
        mods,
        false
      );
      return {
        r: composeLUTs(buildLUT(curves.r || defaultPoints(), interpolation, false), masterRGB, q),
        g: composeLUTs(buildLUT(curves.g || defaultPoints(), interpolation, false), masterRGB, q),
        b: composeLUTs(buildLUT(curves.b || defaultPoints(), interpolation, false), masterRGB, q)
      };
    }

    var masterCMYK = applyToneModifiersToLUT(
      buildLUT(curves.master || defaultPoints(), interpolation, false),
      mods,
      true
    );
    return {
      c: composeLUTs(buildLUT(curves.c || defaultPoints(), interpolation, false), masterCMYK, q),
      m: composeLUTs(buildLUT(curves.m || defaultPoints(), interpolation, false), masterCMYK, q),
      y: composeLUTs(buildLUT(curves.y || defaultPoints(), interpolation, false), masterCMYK, q),
      k: composeLUTs(buildLUT(curves.k || defaultPoints(), interpolation, false), masterCMYK, q)
    };
  }

  /**
   * Sample a normalized LUT at normalized x in [0, 1] with linear interpolation.
   */
  function sampleLUT(lut, x) {
    var cx = clamp(x, 0, 1);
    var pos = cx * (lut.length - 1);
    var i0 = Math.floor(pos);
    var i1 = Math.min(lut.length - 1, i0 + 1);
    var f = pos - i0;
    return lut[i0] * (1 - f) + lut[i1] * f;
  }

  /**
   * Check whether a curve is effectively identity (no change).
   */
  function isIdentityCurve(points) {
    var pts = normalizePoints(points);
    if (pts.length !== 2) return false;
    return (
      Math.abs(pts[0].x) < 1e-4 &&
      Math.abs(pts[0].y) < 1e-4 &&
      Math.abs(pts[1].x - 1) < 1e-4 &&
      Math.abs(pts[1].y - 1) < 1e-4
    );
  }

  /**
   * Compute an Auto-Contrast curve from a 256-bin histogram by clipping low/high tails.
   */
  function computeAutoCurve(histogram, clipPercent) {
    var clip = typeof clipPercent === 'number' ? clipPercent : 0.01;
    if (!histogram || histogram.length === 0) return defaultPoints();

    var total = 0;
    for (var i = 0; i < histogram.length; i++) total += histogram[i];
    if (total === 0) return defaultPoints();

    var lowTarget = total * clip;
    var highTarget = total * (1 - clip);
    var acc = 0;
    var lowIdx = 0;
    var highIdx = histogram.length - 1;

    for (var j = 0; j < histogram.length; j++) {
      acc += histogram[j];
      if (acc >= lowTarget) {
        lowIdx = j;
        break;
      }
    }

    acc = 0;
    for (var k = 0; k < histogram.length; k++) {
      acc += histogram[k];
      if (acc >= highTarget) {
        highIdx = k;
        break;
      }
    }

    var x0 = clamp(lowIdx / (histogram.length - 1), 0, 0.85);
    var x1 = clamp(highIdx / (histogram.length - 1), Math.max(0.15, x0 + 0.05), 1);

    return [
      { x: Math.round(x0 * 100) / 100, y: 0 },
      { x: Math.round(x1 * 100) / 100, y: 1 }
    ];
  }

  /**
   * Create a fresh empty curve set for RGB or CMYK.
   */
  function createDefaultCurves(colorMode) {
    if (colorMode === 'RGB') {
      return {
        master: defaultPoints(),
        r: defaultPoints(),
        g: defaultPoints(),
        b: defaultPoints()
      };
    }
    return {
      master: defaultPoints(),
      c: defaultPoints(),
      m: defaultPoints(),
      y: defaultPoints(),
      k: defaultPoints()
    };
  }

  /**
   * Curated built-in presets for vector color grading.
   */
  var PRESETS = {
    linear: {
      name: 'Linear (Default)',
      nameTr: 'Doğrusal (Varsayılan)',
      curves: function (mode) {
        return createDefaultCurves(mode);
      }
    },
    sCurve: {
      name: 'Medium Contrast (S-Curve)',
      nameTr: 'Orta Kontrast (S-Eğrisi)',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master = [
          { x: 0, y: 0 },
          { x: 0.25, y: 0.18 },
          { x: 0.75, y: 0.82 },
          { x: 1, y: 1 }
        ];
        return base;
      }
    },
    strongContrast: {
      name: 'Strong Contrast',
      nameTr: 'Güçlü Kontrast',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master = [
          { x: 0.05, y: 0 },
          { x: 0.25, y: 0.12 },
          { x: 0.75, y: 0.88 },
          { x: 0.95, y: 1 }
        ];
        return base;
      }
    },
    matteFilm: {
      name: 'Matte / Faded Film',
      nameTr: 'Mat / Soluk Film',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master = [
          { x: 0, y: 0.08 },
          { x: 0.25, y: 0.22 },
          { x: 0.75, y: 0.78 },
          { x: 1, y: 0.92 }
        ];
        return base;
      }
    },
    liftMidtones: {
      name: 'Brighten / Lift Midtones',
      nameTr: 'Orta Tonları Aç',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        // In CMYK higher ink = darker, so lifting midtones means lowering ink; in RGB raising value
        base.master =
          mode === 'CMYK'
            ? [
                { x: 0, y: 0 },
                { x: 0.5, y: 0.36 },
                { x: 1, y: 1 }
              ]
            : [
                { x: 0, y: 0 },
                { x: 0.5, y: 0.64 },
                { x: 1, y: 1 }
              ];
        return base;
      }
    },
    deepenMidtones: {
      name: 'Darken / Rich Midtones',
      nameTr: 'Orta Tonları Koyulaştır',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master =
          mode === 'CMYK'
            ? [
                { x: 0, y: 0 },
                { x: 0.5, y: 0.64 },
                { x: 1, y: 1 }
              ]
            : [
                { x: 0, y: 0 },
                { x: 0.5, y: 0.36 },
                { x: 1, y: 1 }
              ];
        return base;
      }
    },
    warmPrint: {
      name: 'Warm Editorial',
      nameTr: 'Sıcak Baskı Tonu',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        if (mode === 'CMYK') {
          base.c = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.42 },
            { x: 1, y: 0.95 }
          ];
          base.m = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.54 },
            { x: 1, y: 1 }
          ];
          base.y = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.58 },
            { x: 1, y: 1 }
          ];
        } else {
          base.r = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.57 },
            { x: 1, y: 1 }
          ];
          base.b = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.43 },
            { x: 1, y: 0.94 }
          ];
        }
        return base;
      }
    },
    coolShadows: {
      name: 'Cool Cyan/Blue',
      nameTr: 'Soğuk Tonlama',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        if (mode === 'CMYK') {
          base.c = [
            { x: 0, y: 0.04 },
            { x: 0.5, y: 0.57 },
            { x: 1, y: 1 }
          ];
          base.y = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.44 },
            { x: 1, y: 0.94 }
          ];
        } else {
          base.r = [
            { x: 0, y: 0 },
            { x: 0.5, y: 0.44 },
            { x: 1, y: 0.95 }
          ];
          base.b = [
            { x: 0, y: 0.05 },
            { x: 0.5, y: 0.56 },
            { x: 1, y: 1 }
          ];
        }
        return base;
      }
    },
    portra400: {
      name: 'Kodak Portra 400 Film',
      nameTr: 'Kodak Portra 400 Film',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        if (mode === 'RGB') {
          base.master = [{ x: 0, y: 0.04 }, { x: 0.25, y: 0.23 }, { x: 0.78, y: 0.82 }, { x: 1, y: 0.96 }];
          base.r = [{ x: 0, y: 0.02 }, { x: 0.5, y: 0.54 }, { x: 1, y: 1 }];
          base.b = [{ x: 0, y: 0.04 }, { x: 0.5, y: 0.47 }, { x: 1, y: 0.93 }];
        } else {
          base.master = [{ x: 0, y: 0.03 }, { x: 0.25, y: 0.21 }, { x: 0.75, y: 0.77 }, { x: 1, y: 0.94 }];
          base.c = [{ x: 0, y: 0 }, { x: 0.5, y: 0.44 }, { x: 1, y: 0.94 }];
          base.y = [{ x: 0, y: 0.03 }, { x: 0.5, y: 0.55 }, { x: 1, y: 0.98 }];
        }
        return base;
      }
    },
    cinestill: {
      name: 'Cinestill Teal & Amber',
      nameTr: 'Cinestill Teal & Amber',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        if (mode === 'RGB') {
          base.master = [{ x: 0, y: 0.03 }, { x: 0.3, y: 0.24 }, { x: 0.75, y: 0.82 }, { x: 1, y: 0.97 }];
          base.r = [{ x: 0, y: 0 }, { x: 0.35, y: 0.28 }, { x: 0.75, y: 0.82 }, { x: 1, y: 1 }];
          base.b = [{ x: 0, y: 0.08 }, { x: 0.35, y: 0.42 }, { x: 0.75, y: 0.68 }, { x: 1, y: 0.9 }];
        } else {
          base.c = [{ x: 0, y: 0 }, { x: 0.7, y: 0.78 }, { x: 1, y: 1 }];
          base.y = [{ x: 0, y: 0.04 }, { x: 0.3, y: 0.36 }, { x: 1, y: 0.92 }];
        }
        return base;
      }
    },
    risograph: {
      name: 'Risograph Print Ink',
      nameTr: 'Risograph Baskı Tonu',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master = [{ x: 0, y: 0.06 }, { x: 0.3, y: 0.24 }, { x: 0.7, y: 0.76 }, { x: 1, y: 0.91 }];
        if (mode === 'CMYK') {
          base.m = [{ x: 0, y: 0.04 }, { x: 0.5, y: 0.62 }, { x: 1, y: 0.96 }];
          base.c = [{ x: 0, y: 0.02 }, { x: 0.5, y: 0.56 }, { x: 1, y: 0.94 }];
        } else {
          base.r = [{ x: 0, y: 0.05 }, { x: 0.5, y: 0.56 }, { x: 1, y: 0.94 }];
          base.g = [{ x: 0, y: 0.03 }, { x: 0.5, y: 0.45 }, { x: 1, y: 0.92 }];
        }
        return base;
      }
    },
    invert: {
      name: 'Invert / Negative',
      nameTr: 'Ters Çevir (Negatif)',
      curves: function (mode) {
        var base = createDefaultCurves(mode);
        base.master = [
          { x: 0, y: 1 },
          { x: 1, y: 0 }
        ];
        return base;
      }
    }
  };

  return {
    LUT_SIZE: LUT_SIZE,
    clamp: clamp,
    quantize5: quantize5,
    clonePoints: clonePoints,
    defaultPoints: defaultPoints,
    normalizePoints: normalizePoints,
    createEvaluator: createEvaluator,
    buildLUT: buildLUT,
    composeLUTs: composeLUTs,
    applyToneModifiersToLUT: applyToneModifiersToLUT,
    buildChannelLUTs: buildChannelLUTs,
    sampleLUT: sampleLUT,
    isIdentityCurve: isIdentityCurve,
    computeAutoCurve: computeAutoCurve,
    createDefaultCurves: createDefaultCurves,
    PRESETS: PRESETS
  };
});
