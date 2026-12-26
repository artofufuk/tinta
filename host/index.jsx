/**
 * Tinta - Adobe Illustrator ExtendScript Host Engine (ES3 compatible)
 *
 * Capabilities:
 *  - Scans active selection recursively (PathItem, CompoundPathItem, GroupItem, TextFrame, PlacedItem, RasterItem)
 *  - Prepress Standards: 2-Stage Hue-Invariant GCR + CMY Total Ink Limit (TIL/TAC) enforcement
 *  - Pantone / SpotColor modes: 'protect' | 'tint' | 'process' (including Lab-backed Pantone+ via ICC)
 *  - Pure K (0/0/0/100), Pure White (0/0/0/0), and [Registration] guards
 *  - Live Max Ink % telemetry + 64-bin vector color histogram
 *  - PlacedItem (linked photo) geometry-preserving relinking & lossless original restore
 */

var TintaHost = (function () {
    var HIST_BINS = 64;
    var EPS = 0.01;
    var _snapshot = [];
    var _placedSnapshot = [];
    var _docMode = 'CMYK';

    // -------------------------------------------------------------------------
    // Minimal ES3 JSON serializer/parser
    // -------------------------------------------------------------------------
    function jsonEscape(str) {
        return '"' + String(str)
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
            .replace(/\t/g, '\\t') + '"';
    }

    function toJSON(val) {
        if (val === null || val === undefined) return 'null';
        var t = typeof val;
        if (t === 'number') return isFinite(val) ? String(val) : '0';
        if (t === 'boolean') return val ? 'true' : 'false';
        if (t === 'string') return jsonEscape(val);
        if (val instanceof Array) {
            var arr = [];
            for (var i = 0; i < val.length; i++) {
                arr.push(toJSON(val[i]));
            }
            return '[' + arr.join(',') + ']';
        }
        var pairs = [];
        for (var k in val) {
            if (val.hasOwnProperty(k)) {
                pairs.push(jsonEscape(k) + ':' + toJSON(val[k]));
            }
        }
        return '{' + pairs.join(',') + '}';
    }

    function parseJSON(str) {
        if (typeof JSON !== 'undefined' && JSON.parse) {
            return JSON.parse(str);
        }
        return eval('(' + str + ')');
    }

    function clamp(v, lo, hi) {
        return v < lo ? lo : v > hi ? hi : v;
    }

    function hypot2(a, b) {
        return Math.sqrt(a * a + b * b);
    }

    function sampleLUT(lut, normX) {
        var x = clamp(normX, 0, 1);
        var pos = x * (lut.length - 1);
        var i0 = Math.floor(pos);
        var i1 = i0 + 1 < lut.length ? i0 + 1 : lut.length - 1;
        var frac = pos - i0;
        var v = lut[i0] * (1 - frac) + lut[i1] * frac;
        return v > 1.0001 ? v / 1000 : v;
    }

    // -------------------------------------------------------------------------
    // Prepress Guards & 2-Stage Hue-Preserving TIL Enforcement
    // -------------------------------------------------------------------------
    function isPureWhite(orig) {
        if (!orig) return false;
        if (orig.type === 'CMYKColor') {
            return orig.c <= EPS && orig.m <= EPS && orig.y <= EPS && orig.k <= EPS;
        }
        if (orig.type === 'GrayColor') {
            return orig.gray <= EPS;
        }
        if (orig.type === 'RGBColor') {
            return orig.r >= 255 - EPS && orig.g >= 255 - EPS && orig.b >= 255 - EPS;
        }
        return false;
    }

    function isProtectedPureK(orig, protectPureK) {
        if (!orig || !protectPureK) return false;
        if (orig.type === 'CMYKColor') {
            return orig.c <= EPS && orig.m <= EPS && orig.y <= EPS && orig.k >= 100 - EPS;
        }
        if (orig.type === 'GrayColor') {
            return orig.gray >= 100 - EPS;
        }
        return false;
    }

    function enforceTIL(cmyk, til, maxK) {
        if (!til || til >= 400) return cmyk;
        var c = clamp(cmyk.c, 0, 100);
        var m = clamp(cmyk.m, 0, 100);
        var y = clamp(cmyk.y, 0, 100);
        var k = clamp(cmyk.k, 0, 100);
        var kCap = (maxK && maxK > 0) ? Math.min(maxK, til) : Math.min(100, til);

        var total = c + m + y + k;
        if (total <= til) {
            return { type: 'CMYKColor', c: c, m: m, y: y, k: k };
        }

        // Stage 1: Hue-invariant GCR transfer (neutral CMY -> K saves 2*d total ink)
        var excess = total - til;
        var gray = Math.min(c, Math.min(m, y));
        var kHeadroom = Math.max(0, kCap - k);
        if (gray > 0 && kHeadroom > 0) {
            var d = Math.min(gray, Math.min(kHeadroom, excess * 0.5));
            c -= d;
            m -= d;
            y -= d;
            k += d;
            total = c + m + y + k;
        }

        // Stage 2: Preserve K, proportionally scale CMY (preserves C:M:Y hue ratios)
        if (total > til) {
            if (k > kCap) k = kCap;
            var cmy = c + m + y;
            var budget = Math.max(0, til - k);
            if (cmy > 1e-4) {
                var scale = budget / cmy;
                if (scale < 1) {
                    c *= scale;
                    m *= scale;
                    y *= scale;
                }
            } else {
                k = Math.min(k, til);
            }
        }

        return { type: 'CMYKColor', c: c, m: m, y: y, k: k };
    }

    function getInkCoverage(colorData) {
        if (!colorData) return 0;
        if (colorData.type === 'CMYKColor') {
            return colorData.c + colorData.m + colorData.y + colorData.k;
        }
        if (colorData.type === 'GrayColor') {
            return colorData.gray;
        }
        return 0;
    }

    // -------------------------------------------------------------------------
    // Color Cloning, Pantone/Spot Conversion & Building
    // -------------------------------------------------------------------------
    function cloneSpotBaseColor(sp) {
        if (!sp || !sp.color) return null;
        var sc = sp.color;
        var stn = sc.typename;
        if (stn === 'CMYKColor') {
            return { type: 'CMYKColor', c: sc.cyan, m: sc.magenta, y: sc.yellow, k: sc.black };
        }
        if (stn === 'RGBColor') {
            return { type: 'RGBColor', r: sc.red, g: sc.green, b: sc.blue };
        }
        if (stn === 'LabColor') {
            return { type: 'LabColor', l: sc.l, a: sc.a, b: sc.b };
        }
        return null;
    }

    function cloneColorData(col) {
        if (!col || !col.typename) return null;
        var tn = col.typename;
        if (tn === 'CMYKColor') {
            return { type: 'CMYKColor', c: col.cyan, m: col.magenta, y: col.yellow, k: col.black };
        }
        if (tn === 'RGBColor') {
            return { type: 'RGBColor', r: col.red, g: col.green, b: col.blue };
        }
        if (tn === 'GrayColor') {
            return { type: 'GrayColor', gray: col.gray };
        }
        if (tn === 'SpotColor') {
            var sp = col.spot;
            var isReg = false;
            try { isReg = (sp.colorType === ColorModel.REGISTRATION); } catch (eReg) {}
            return {
                type: 'SpotColor',
                spot: sp,
                tint: col.tint,
                isRegistration: isReg,
                spotColor: cloneSpotBaseColor(sp)
            };
        }
        return null;
    }

    function spotToProcessData(orig, docMode) {
        var t = clamp(orig.tint / 100, 0, 1);
        var sc = orig.spotColor;
        if (!sc) return orig;

        if (sc.type === 'CMYKColor') {
            return { type: 'CMYKColor', c: sc.c * t, m: sc.m * t, y: sc.y * t, k: sc.k * t };
        }
        if (sc.type === 'RGBColor') {
            return {
                type: 'RGBColor',
                r: 255 - (255 - sc.r) * t,
                g: 255 - (255 - sc.g) * t,
                b: 255 - (255 - sc.b) * t
            };
        }
        if (sc.type === 'LabColor') {
            try {
                var destSpace = (docMode === 'RGB') ? ImageColorSpace.RGB : ImageColorSpace.CMYK;
                var conv = app.convertSampleColor(
                    ImageColorSpace.LAB,
                    [sc.l, sc.a, sc.b],
                    destSpace,
                    ColorConvertPurpose.defaultpurpose,
                    false,
                    false
                );
                if (docMode === 'RGB') {
                    return {
                        type: 'RGBColor',
                        r: 255 - (255 - conv[0]) * t,
                        g: 255 - (255 - conv[1]) * t,
                        b: 255 - (255 - conv[2]) * t
                    };
                }
                return {
                    type: 'CMYKColor',
                    c: conv[0] * t,
                    m: conv[1] * t,
                    y: conv[2] * t,
                    k: conv[3] * t
                };
            } catch (eLab) {
                return orig;
            }
        }
        return orig;
    }

    function buildColorObject(data) {
        if (!data) return null;
        if (data.type === 'CMYKColor') {
            var c = new CMYKColor();
            c.cyan = clamp(data.c, 0, 100);
            c.magenta = clamp(data.m, 0, 100);
            c.yellow = clamp(data.y, 0, 100);
            c.black = clamp(data.k, 0, 100);
            return c;
        }
        if (data.type === 'RGBColor') {
            var r = new RGBColor();
            r.red = clamp(data.r, 0, 255);
            r.green = clamp(data.g, 0, 255);
            r.blue = clamp(data.b, 0, 255);
            return r;
        }
        if (data.type === 'GrayColor') {
            var g = new GrayColor();
            g.gray = clamp(data.gray, 0, 100);
            return g;
        }
        if (data.type === 'SpotColor') {
            var s = new SpotColor();
            s.spot = data.spot;
            s.tint = clamp(data.tint, 0, 100);
            return s;
        }
        return null;
    }

    function transformColorData(orig, mode, luts, masterLut, prepress) {
        if (!orig) return null;

        var spotMode = (prepress && prepress.spotMode) ? prepress.spotMode : 'tint';
        var protectPureK = !!(prepress && prepress.protectPureK);
        var protectWhite = !!(prepress && prepress.protectWhite);
        var til = (prepress && prepress.autoClampTil && prepress.til) ? prepress.til : 0;
        var maxK = (prepress && prepress.maxK) ? prepress.maxK : 100;

        // 1. Pantone / SpotColor handling
        if (orig.type === 'SpotColor') {
            if (orig.isRegistration || spotMode === 'protect') return orig;
            if (spotMode === 'tint') {
                var newTint = (mode === 'RGB')
                    ? (1 - sampleLUT(masterLut, 1 - orig.tint / 100)) * 100
                    : sampleLUT(masterLut, orig.tint / 100) * 100;
                return {
                    type: 'SpotColor',
                    spot: orig.spot,
                    tint: newTint,
                    isRegistration: false,
                    spotColor: orig.spotColor
                };
            }
            if (spotMode === 'process') {
                orig = spotToProcessData(orig, _docMode);
                if (!orig || orig.type === 'SpotColor') return orig;
            }
        }

        // 2. Pure White & Pure K guards
        if (protectWhite && isPureWhite(orig)) return orig;
        if (isProtectedPureK(orig, protectPureK)) return orig;

        var res = orig;

        // 3. Channel LUT transforms (native + cross-space CMYK<->RGB)
        if (orig.type === 'CMYKColor') {
            if (mode === 'CMYK' && luts.c) {
                res = {
                    type: 'CMYKColor',
                    c: sampleLUT(luts.c, orig.c / 100) * 100,
                    m: sampleLUT(luts.m, orig.m / 100) * 100,
                    y: sampleLUT(luts.y, orig.y / 100) * 100,
                    k: sampleLUT(luts.k, orig.k / 100) * 100
                };
            } else if (mode === 'RGB' && luts.r) {
                var rIn = (1 - orig.c / 100) * (1 - orig.k / 100);
                var gIn = (1 - orig.m / 100) * (1 - orig.k / 100);
                var bIn = (1 - orig.y / 100) * (1 - orig.k / 100);
                var rOut = sampleLUT(luts.r, rIn);
                var gOut = sampleLUT(luts.g, gIn);
                var bOut = sampleLUT(luts.b, bIn);
                var kOut = 1 - Math.max(rOut, Math.max(gOut, bOut));
                var denom = 1 - kOut;
                res = {
                    type: 'CMYKColor',
                    c: denom > 1e-4 ? ((1 - rOut - kOut) / denom) * 100 : 0,
                    m: denom > 1e-4 ? ((1 - gOut - kOut) / denom) * 100 : 0,
                    y: denom > 1e-4 ? ((1 - bOut - kOut) / denom) * 100 : 0,
                    k: kOut * 100
                };
            } else {
                res = {
                    type: 'CMYKColor',
                    c: sampleLUT(masterLut, orig.c / 100) * 100,
                    m: sampleLUT(masterLut, orig.m / 100) * 100,
                    y: sampleLUT(masterLut, orig.y / 100) * 100,
                    k: sampleLUT(masterLut, orig.k / 100) * 100
                };
            }
        } else if (orig.type === 'RGBColor') {
            if (mode === 'RGB' && luts.r) {
                res = {
                    type: 'RGBColor',
                    r: sampleLUT(luts.r, orig.r / 255) * 255,
                    g: sampleLUT(luts.g, orig.g / 255) * 255,
                    b: sampleLUT(luts.b, orig.b / 255) * 255
                };
            } else if (mode === 'CMYK' && luts.c) {
                var rn = orig.r / 255, gn = orig.g / 255, bn = orig.b / 255;
                var kIn = 1 - Math.max(rn, Math.max(gn, bn));
                var d = 1 - kIn;
                var cIn = d > 1e-4 ? (1 - rn - kIn) / d : 0;
                var mIn = d > 1e-4 ? (1 - gn - kIn) / d : 0;
                var yIn = d > 1e-4 ? (1 - bn - kIn) / d : 0;
                var cOut = sampleLUT(luts.c, cIn);
                var mOut = sampleLUT(luts.m, mIn);
                var yOut = sampleLUT(luts.y, yIn);
                var kOut2 = sampleLUT(luts.k, kIn);
                res = {
                    type: 'RGBColor',
                    r: (1 - cOut) * (1 - kOut2) * 255,
                    g: (1 - mOut) * (1 - kOut2) * 255,
                    b: (1 - yOut) * (1 - kOut2) * 255
                };
            } else {
                res = {
                    type: 'RGBColor',
                    r: sampleLUT(masterLut, orig.r / 255) * 255,
                    g: sampleLUT(masterLut, orig.g / 255) * 255,
                    b: sampleLUT(masterLut, orig.b / 255) * 255
                };
            }
        } else if (orig.type === 'GrayColor') {
            var lut = (mode === 'CMYK' && luts.k) ? luts.k : masterLut;
            res = {
                type: 'GrayColor',
                gray: sampleLUT(lut, orig.gray / 100) * 100
            };
        }

        // 3b. Vector Temp / Tint / Vibrance / Saturation & CMYK Soft-Proof (100% parity with Photo Engine)
        var ft = prepress && prepress.fineTune;
        var hasFt = !!(ft && (Math.abs(ft.temp || 0) > 0.5 || Math.abs(ft.tint || 0) > 0.5 || Math.abs(ft.vibrance || 0) > 0.5 || Math.abs(ft.saturation || 0) > 0.5));
        var softPrf = !!(prepress && prepress.softProofCmyk);

        if ((hasFt || softPrf) && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var fr, fg, fb;
            if (res.type === 'CMYKColor') {
                fr = (1 - res.c / 100) * (1 - res.k / 100) * 255;
                fg = (1 - res.m / 100) * (1 - res.k / 100) * 255;
                fb = (1 - res.y / 100) * (1 - res.k / 100) * 255;
            } else {
                fr = res.r; fg = res.g; fb = res.b;
            }

            if (hasFt) {
                var tp = (ft.temp || 0) / 100, ti = (ft.tint || 0) / 100;
                if (Math.abs(tp) > 1e-4 || Math.abs(ti) > 1e-4) {
                    var yl = (0.2126 * fr + 0.7152 * fg + 0.0722 * fb) / 255;
                    var wt = 1 - (2 * yl - 1) * (2 * yl - 1);
                    fr += (tp * 36 + ti * 14) * wt;
                    fg += (-ti * 28) * wt;
                    fb += (-tp * 36 + ti * 14) * wt;
                }
                var vb = (ft.vibrance || 0) / 100, st = (ft.saturation || 0) / 100;
                if (Math.abs(vb) > 1e-4 || Math.abs(st) > 1e-4) {
                    var lumV = 0.2126 * fr + 0.7152 * fg + 0.0722 * fb;
                    var mxV = Math.max(fr, Math.max(fg, fb));
                    var mnV = Math.min(fr, Math.min(fg, fb));
                    var curS = mxV > 0 ? (mxV - mnV) / mxV : 0;
                    var sg = (fr > fg && fg > fb) ? 0.65 : 1.0;
                    var fac = 1 + st + vb * (1 - curS) * sg;
                    fr = lumV + (fr - lumV) * fac;
                    fg = lumV + (fg - lumV) * fac;
                    fb = lumV + (fb - lumV) * fac;
                }
            }

            if (softPrf) {
                var lSp = 0.2126 * fr + 0.7152 * fg + 0.0722 * fb;
                fr = 12 + (lSp + (fr - lSp) * 0.86) * 0.93;
                fg = 12 + (lSp + (fg - lSp) * 0.82) * 0.93;
                fb = 14 + (lSp + (fb - lSp) * 0.78) * 0.91;
            }

            if (res.type === 'RGBColor') {
                res = { type: 'RGBColor', r: clamp(fr, 0, 255), g: clamp(fg, 0, 255), b: clamp(fb, 0, 255) };
            } else {
                var rF = clamp(fr / 255, 0, 1), gF = clamp(fg / 255, 0, 1), bF = clamp(fb / 255, 0, 1);
                var kF = 1 - Math.max(rF, Math.max(gF, bF));
                var dF = 1 - kF;
                res = {
                    type: 'CMYKColor',
                    c: dF > 1e-4 ? ((1 - rF - kF) / dF) * 100 : 0,
                    m: dF > 1e-4 ? ((1 - gF - kF) / dF) * 100 : 0,
                    y: dF > 1e-4 ? ((1 - bF - kF) / dF) * 100 : 0,
                    k: kF * 100
                };
            }
        }

        // 4. Optional B&W Monochrome & Split-Toning on vectors
        var bwOn = !!(prepress && prepress.bwEnabled);
        var sp = prepress && prepress.splitTone;
        var hasSplit = !!(sp && sp.enabled && (sp.shadowSat > 0 || sp.highlightSat > 0));

        if (bwOn && res) {
            if (res.type === 'CMYKColor') {
                // Convert CMYK vector cleanly to pure K-channel grayscale (press-safe!)
                var rBw = (1 - res.c / 100) * (1 - res.k / 100);
                var gBw = (1 - res.m / 100) * (1 - res.k / 100);
                var bBw = (1 - res.y / 100) * (1 - res.k / 100);
                var lumBw = 0.299 * rBw + 0.587 * gBw + 0.114 * bBw;
                res = { type: 'CMYKColor', c: 0, m: 0, y: 0, k: clamp((1 - lumBw) * 100, 0, 100) };
            } else if (res.type === 'RGBColor') {
                var gVal = clamp(0.299 * res.r + 0.587 * res.g + 0.114 * res.b, 0, 255);
                res = { type: 'RGBColor', r: gVal, g: gVal, b: gVal };
            }
        }

        if (hasSplit && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var sr, sg, sb;
            if (res.type === 'CMYKColor') {
                sr = (1 - res.c / 100) * (1 - res.k / 100) * 255;
                sg = (1 - res.m / 100) * (1 - res.k / 100) * 255;
                sb = (1 - res.y / 100) * (1 - res.k / 100) * 255;
            } else {
                sr = res.r; sg = res.g; sb = res.b;
            }
            var ln = clamp((0.2126 * sr + 0.7152 * sg + 0.0722 * sb) / 255, 0, 1);
            var shM = ln < 0.5 ? (1 - ln * 2) * (1 - ln * 2) * (sp.shadowSat / 100) * 0.42 : 0;
            var hiM = ln > 0.5 ? ((ln - 0.5) * 2) * ((ln - 0.5) * 2) * (sp.highlightSat / 100) * 0.42 : 0;
            if (shM > 0 && sp.shRgb) {
                sr = sr * (1 - shM) + sp.shRgb[0] * 255 * shM;
                sg = sg * (1 - shM) + sp.shRgb[1] * 255 * shM;
                sb = sb * (1 - shM) + sp.shRgb[2] * 255 * shM;
            }
            if (hiM > 0 && sp.hiRgb) {
                sr = sr * (1 - hiM) + sp.hiRgb[0] * 255 * hiM;
                sg = sg * (1 - hiM) + sp.hiRgb[1] * 255 * hiM;
                sb = sb * (1 - hiM) + sp.hiRgb[2] * 255 * hiM;
            }
            if (res.type === 'RGBColor') {
                res = { type: 'RGBColor', r: clamp(sr, 0, 255), g: clamp(sg, 0, 255), b: clamp(sb, 0, 255) };
            } else {
                var r2 = clamp(sr / 255, 0, 1), g2 = clamp(sg / 255, 0, 1), b2 = clamp(sb / 255, 0, 1);
                var k2 = 1 - Math.max(r2, Math.max(g2, b2));
                var d2 = 1 - k2;
                res = {
                    type: 'CMYKColor',
                    c: d2 > 1e-4 ? ((1 - r2 - k2) / d2) * 100 : 0,
                    m: d2 > 1e-4 ? ((1 - g2 - k2) / d2) * 100 : 0,
                    y: d2 > 1e-4 ? ((1 - b2 - k2) / d2) * 100 : 0,
                    k: k2 * 100
                };
            }
        }

        // 4b. 3-Way DaVinci Lift / Gamma / Gain Color Wheels on vectors
        var wh = prepress && prepress.wheels;
        if (wh && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var wr, wg, wb;
            if (res.type === 'CMYKColor') {
                wr = (1 - res.c / 100) * (1 - res.k / 100) * 255;
                wg = (1 - res.m / 100) * (1 - res.k / 100) * 255;
                wb = (1 - res.y / 100) * (1 - res.k / 100) * 255;
            } else {
                wr = res.r; wg = res.g; wb = res.b;
            }
            var lwh = clamp((0.2126 * wr + 0.7152 * wg + 0.0722 * wb) / 255, 0, 1);
            var mL = (1 - lwh) * (1 - lwh) * 85;
            var mG = 4 * lwh * (1 - lwh) * 75;
            var mH = lwh * lwh * 85;
            wr += (wh.lR || 0) * mL + (wh.gR || 0) * mG + (wh.hR || 0) * mH;
            wg += (wh.lG || 0) * mL + (wh.gG || 0) * mG + (wh.hG || 0) * mH;
            wb += (wh.lB || 0) * mL + (wh.gB || 0) * mG + (wh.hB || 0) * mH;
            if (res.type === 'RGBColor') {
                res = { type: 'RGBColor', r: clamp(wr, 0, 255), g: clamp(wg, 0, 255), b: clamp(wb, 0, 255) };
            } else {
                var r3 = clamp(wr / 255, 0, 1), g3 = clamp(wg / 255, 0, 1), b3 = clamp(wb / 255, 0, 1);
                var k3 = 1 - Math.max(r3, Math.max(g3, b3));
                var d3 = 1 - k3;
                res = {
                    type: 'CMYKColor',
                    c: d3 > 1e-4 ? ((1 - r3 - k3) / d3) * 100 : 0,
                    m: d3 > 1e-4 ? ((1 - g3 - k3) / d3) * 100 : 0,
                    y: d3 > 1e-4 ? ((1 - b3 - k3) / d3) * 100 : 0,
                    k: k3 * 100
                };
            }
        }

        // 4c. Hue Shift (-180..+180 deg) on vectors
        var hueDeg = (prepress && prepress.hueShift) ? prepress.hueShift : 0;
        if (Math.abs(hueDeg) > 0.5 && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var hr0, hg0, hb0;
            if (res.type === 'CMYKColor') {
                hr0 = (1 - res.c / 100) * (1 - res.k / 100) * 255;
                hg0 = (1 - res.m / 100) * (1 - res.k / 100) * 255;
                hb0 = (1 - res.y / 100) * (1 - res.k / 100) * 255;
            } else {
                hr0 = res.r; hg0 = res.g; hb0 = res.b;
            }
            var radH = hueDeg * Math.PI / 180;
            var cosH = Math.cos(radH), sinH = Math.sin(radH), sq3H = 1 / Math.sqrt(3), kH = (1 - cosH) / 3;
            var hr1 = (cosH + kH) * hr0 + (kH - sq3H * sinH) * hg0 + (kH + sq3H * sinH) * hb0;
            var hg1 = (kH + sq3H * sinH) * hr0 + (cosH + kH) * hg0 + (kH - sq3H * sinH) * hb0;
            var hb1 = (kH - sq3H * sinH) * hr0 + (kH + sq3H * sinH) * hg0 + (cosH + kH) * hb0;
            if (res.type === 'RGBColor') {
                res = { type: 'RGBColor', r: clamp(hr1, 0, 255), g: clamp(hg1, 0, 255), b: clamp(hb1, 0, 255) };
            } else {
                var r4 = clamp(hr1 / 255, 0, 1), g4 = clamp(hg1 / 255, 0, 1), b4 = clamp(hb1 / 255, 0, 1);
                var k4 = 1 - Math.max(r4, Math.max(g4, b4));
                var d4 = 1 - k4;
                res = {
                    type: 'CMYKColor',
                    c: d4 > 1e-4 ? ((1 - r4 - k4) / d4) * 100 : 0,
                    m: d4 > 1e-4 ? ((1 - g4 - k4) / d4) * 100 : 0,
                    y: d4 > 1e-4 ? ((1 - b4 - k4) / d4) * 100 : 0,
                    k: k4 * 100
                };
            }
        }

        // 4d. Photoshop-Exact Selective Color (9 ranges: reds..blacks -> C/M/Y/K deltas)
        var selCol = prepress && prepress.selectiveColor;
        if (selCol && selCol.active && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var scR, scG, scB;
            if (res.type === 'CMYKColor') {
                scR = (1 - res.c / 100) * (1 - res.k / 100);
                scG = (1 - res.m / 100) * (1 - res.k / 100);
                scB = (1 - res.y / 100) * (1 - res.k / 100);
            } else {
                scR = res.r / 255; scG = res.g / 255; scB = res.b / 255;
            }
            var mxS = Math.max(scR, Math.max(scG, scB));
            var mnS = Math.min(scR, Math.min(scG, scB));
            var weights = {
                reds:     Math.max(0, scR - Math.max(scG, scB)),
                yellows:  Math.max(0, Math.min(scR, scG) - scB),
                greens:   Math.max(0, scG - Math.max(scR, scB)),
                cyans:    Math.max(0, Math.min(scG, scB) - scR),
                blues:    Math.max(0, scB - Math.max(scR, scG)),
                magentas: Math.max(0, Math.min(scR, scB) - scG),
                whites:   mnS,
                blacks:   1 - mxS,
                neutrals: Math.max(0, 1 - (Math.abs(mxS - 0.5) + Math.abs(mnS - 0.5)))
            };
            var dC = 0, dM = 0, dY = 0, dK = 0;
            for (var rk in weights) {
                if (weights.hasOwnProperty(rk) && weights[rk] > 1e-4 && selCol.ranges && selCol.ranges[rk]) {
                    var adj = selCol.ranges[rk];
                    var wtS = weights[rk];
                    dC += (adj.c || 0) * wtS;
                    dM += (adj.m || 0) * wtS;
                    dY += (adj.y || 0) * wtS;
                    dK += (adj.k || 0) * wtS;
                }
            }
            if (Math.abs(dC) + Math.abs(dM) + Math.abs(dY) + Math.abs(dK) > 0.01) {
                if (res.type === 'CMYKColor') {
                    res = {
                        type: 'CMYKColor',
                        c: clamp(res.c + dC, 0, 100),
                        m: clamp(res.m + dM, 0, 100),
                        y: clamp(res.y + dY, 0, 100),
                        k: clamp(res.k + dK, 0, 100)
                    };
                } else {
                    var cS = clamp((1 - scR) * 100 + dC + dK, 0, 100) / 100;
                    var mS = clamp((1 - scG) * 100 + dM + dK, 0, 100) / 100;
                    var yS = clamp((1 - scB) * 100 + dY + dK, 0, 100) / 100;
                    res = { type: 'RGBColor', r: (1 - cS) * 255, g: (1 - mS) * 255, b: (1 - yS) * 255 };
                }
            }
        }

        // 4e. True Vector Gradient Map (Duotone / Tritone luminance mapping)
        var gm = prepress && prepress.gradientMap;
        if (gm && gm.enabled && gm.mix > 0 && res && (res.type === 'RGBColor' || res.type === 'CMYKColor')) {
            var gr0, gg0, gb0;
            if (res.type === 'CMYKColor') {
                gr0 = (1 - res.c / 100) * (1 - res.k / 100) * 255;
                gg0 = (1 - res.m / 100) * (1 - res.k / 100) * 255;
                gb0 = (1 - res.y / 100) * (1 - res.k / 100) * 255;
            } else {
                gr0 = res.r; gg0 = res.g; gb0 = res.b;
            }
            var lGm = clamp((0.2126 * gr0 + 0.7152 * gg0 + 0.0722 * gb0) / 255, 0, 1);
            if (gm.reverse) lGm = 1 - lGm;
            var c0 = gm.c0, c1 = gm.c1, c2 = gm.c2;
            var mr, mg, mb;
            if (lGm < 0.5) {
                var t1 = lGm * 2;
                mr = c0[0] + (c1[0] - c0[0]) * t1;
                mg = c0[1] + (c1[1] - c0[1]) * t1;
                mb = c0[2] + (c1[2] - c0[2]) * t1;
            } else {
                var t2 = (lGm - 0.5) * 2;
                mr = c1[0] + (c2[0] - c1[0]) * t2;
                mg = c1[1] + (c2[1] - c1[1]) * t2;
                mb = c1[2] + (c2[2] - c1[2]) * t2;
            }
            var mxAmt = clamp(gm.mix / 100, 0, 1);
            var outR = gr0 * (1 - mxAmt) + mr * mxAmt;
            var outG = gg0 * (1 - mxAmt) + mg * mxAmt;
            var outB = gb0 * (1 - mxAmt) + mb * mxAmt;
            if (res.type === 'RGBColor') {
                res = { type: 'RGBColor', r: clamp(outR, 0, 255), g: clamp(outG, 0, 255), b: clamp(outB, 0, 255) };
            } else {
                var r5 = clamp(outR / 255, 0, 1), g5 = clamp(outG / 255, 0, 1), b5 = clamp(outB / 255, 0, 1);
                var k5 = 1 - Math.max(r5, Math.max(g5, b5));
                var d5 = 1 - k5;
                res = {
                    type: 'CMYKColor',
                    c: d5 > 1e-4 ? ((1 - r5 - k5) / d5) * 100 : 0,
                    m: d5 > 1e-4 ? ((1 - g5 - k5) / d5) * 100 : 0,
                    y: d5 > 1e-4 ? ((1 - b5 - k5) / d5) * 100 : 0,
                    k: k5 * 100
                };
            }
        }

        // 5. Total Ink Limit (TIL) enforcement for CMYK
        if (res && res.type === 'CMYKColor' && til > 0 && til < 400) {
            res = enforceTIL(res, til, maxK);
        }

        return res;
    }

    // -------------------------------------------------------------------------
    // Histogram Helpers
    // -------------------------------------------------------------------------
    function makeBins() {
        var b = [];
        for (var i = 0; i < HIST_BINS; i++) b.push(0);
        return b;
    }

    function addSampleToHistogram(hist, colorData, docMode) {
        if (!colorData) return;
        var idx;
        if (docMode === 'CMYK') {
            if (colorData.type === 'CMYKColor') {
                hist.c[clamp(Math.floor((colorData.c / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                hist.m[clamp(Math.floor((colorData.m / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                hist.y[clamp(Math.floor((colorData.y / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                hist.k[clamp(Math.floor((colorData.k / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                var avg = (colorData.c + colorData.m + colorData.y + colorData.k) / 400;
                hist.master[clamp(Math.floor(avg * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
            } else if (colorData.type === 'GrayColor') {
                idx = clamp(Math.floor((colorData.gray / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1);
                hist.k[idx]++;
                hist.master[idx]++;
            } else if (colorData.type === 'SpotColor') {
                idx = clamp(Math.floor((colorData.tint / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1);
                hist.master[idx]++;
            }
        } else {
            if (colorData.type === 'RGBColor') {
                hist.r[clamp(Math.floor((colorData.r / 255) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                hist.g[clamp(Math.floor((colorData.g / 255) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                hist.b[clamp(Math.floor((colorData.b / 255) * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
                var lum = (0.299 * colorData.r + 0.587 * colorData.g + 0.114 * colorData.b) / 255;
                hist.master[clamp(Math.floor(lum * (HIST_BINS - 1)), 0, HIST_BINS - 1)]++;
            } else if (colorData.type === 'GrayColor') {
                idx = clamp(Math.floor(((100 - colorData.gray) / 100) * (HIST_BINS - 1)), 0, HIST_BINS - 1);
                hist.r[idx]++;
                hist.g[idx]++;
                hist.b[idx]++;
                hist.master[idx]++;
            }
        }
    }

    // -------------------------------------------------------------------------
    // PlacedItem (Linked Photo) Snapshot & Geometry-Preserving Relink
    // -------------------------------------------------------------------------
    function capturePlacedItem(item, counts) {
        var f = null;
        try {
            f = item.file;
        } catch (e) {
            counts.missingLinks++;
            return;
        }
        if (!f || !f.exists) {
            counts.missingLinks++;
            return;
        }
        var m = item.matrix;
        var pos = item.position;
        var sx = hypot2(m.mValueA, m.mValueB);
        var sy = hypot2(m.mValueC, m.mValueD);
        var stretched = (sx > 1e-4 && sy > 1e-4) && (Math.abs(sx - sy) / Math.max(sx, sy) > 0.02);
        counts.placed++;

        _placedSnapshot.push({
            id: 'p_' + _placedSnapshot.length,
            item: item,
            name: f.displayName || f.name,
            origFilePath: f.fsName,
            currentFilePath: f.fsName,
            left: pos[0],
            top: pos[1],
            width: item.width,
            height: item.height,
            stretched: stretched,
            mA: m.mValueA,
            mB: m.mValueB,
            mC: m.mValueC,
            mD: m.mValueD
        });
    }

    function relinkPlacedEntry(entry, filePath) {
        var newFile = new File(filePath);
        if (!newFile.exists) return false;

        var item = entry.item;
        var prevUI = app.userInteractionLevel;
        app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
        try {
            item.file = newFile;

            // Defensive geometry restore if DPI metadata changed during relink
            var curM = item.matrix;
            var origSX = hypot2(entry.mA, entry.mB);
            var origSY = hypot2(entry.mC, entry.mD);
            var curSX = hypot2(curM.mValueA, curM.mValueB);
            var curSY = hypot2(curM.mValueC, curM.mValueD);

            if (curSX > 1e-6 && curSY > 1e-6) {
                var rx = origSX / curSX;
                var ry = origSY / curSY;
                if (Math.abs(rx - 1) > 1e-4 || Math.abs(ry - 1) > 1e-4) {
                    item.resize(rx * 100, ry * 100, true, true, true, true, 100, Transformation.CENTER);
                }
            }

            var curPos = item.position;
            if (Math.abs(curPos[0] - entry.left) > 0.01 || Math.abs(curPos[1] - entry.top) > 0.01) {
                item.position = [entry.left, entry.top];
            }

            entry.currentFilePath = filePath;
            return true;
        } catch (e) {
            return false;
        } finally {
            app.userInteractionLevel = prevUI;
        }
    }

    // -------------------------------------------------------------------------
    // Selection Traversal
    // -------------------------------------------------------------------------
    function captureColorTarget(targetObj, prop, kind, isText, counts, hist, docMode, seenGradients, inkTracker) {
        var col;
        try { col = targetObj[prop]; } catch (e) { return; }
        if (!col || !col.typename || col.typename === 'NoColor') return;

        if (col.typename === 'GradientColor') {
            var grad = col.gradient;
            if (!grad) return;
            counts.gradient++;
            if (seenGradients[grad.name]) return;
            seenGradients[grad.name] = true;

            var stops = grad.gradientStops;
            for (var s = 0; s < stops.length; s++) {
                var stopData = cloneColorData(stops[s].color);
                if (stopData) {
                    var sInk = getInkCoverage(stopData);
                    if (sInk > inkTracker.maxInk) inkTracker.maxInk = sInk;
                    _snapshot.push({
                        kind: 'gradientStop',
                        role: kind,
                        isText: isText,
                        target: stops[s],
                        prop: 'color',
                        original: stopData
                    });
                    addSampleToHistogram(hist, stopData, docMode);
                }
            }
            return;
        }

        var data = cloneColorData(col);
        if (!data) return;

        var ink = getInkCoverage(data);
        if (ink > inkTracker.maxInk) inkTracker.maxInk = ink;

        if (data.type === 'SpotColor') {
            if (data.isRegistration) {
                inkTracker.hasRegistration = true;
            } else {
                counts.spot++;
                if (data.spot && data.spot.name && !inkTracker.spotNamesMap[data.spot.name]) {
                    inkTracker.spotNamesMap[data.spot.name] = true;
                    inkTracker.spotNames.push(data.spot.name);
                }
            }
        }
        if (kind === 'fill') counts.fill++;
        if (kind === 'stroke') counts.stroke++;

        _snapshot.push({
            kind: kind,
            role: kind,
            isText: isText,
            target: targetObj,
            prop: prop,
            original: data
        });
        addSampleToHistogram(hist, data, docMode);
    }

    function traverseItem(item, counts, hist, docMode, seenGradients, inkTracker) {
        if (!item) return;
        try { if (item.locked || item.hidden) return; } catch (e) {}

        var tn = item.typename;

        if (tn === 'PathItem') {
            if (item.filled) {
                captureColorTarget(item, 'fillColor', 'fill', false, counts, hist, docMode, seenGradients, inkTracker);
            }
            if (item.stroked) {
                if (item.strokeWidth > 0 && item.strokeWidth < 0.25) {
                    inkTracker.hairlineCount++;
                }
                captureColorTarget(item, 'strokeColor', 'stroke', false, counts, hist, docMode, seenGradients, inkTracker);
            }
        } else if (tn === 'CompoundPathItem') {
            for (var i = 0; i < item.pathItems.length; i++) {
                traverseItem(item.pathItems[i], counts, hist, docMode, seenGradients, inkTracker);
            }
        } else if (tn === 'GroupItem') {
            for (var j = 0; j < item.pageItems.length; j++) {
                traverseItem(item.pageItems[j], counts, hist, docMode, seenGradients, inkTracker);
            }
        } else if (tn === 'TextFrame') {
            counts.text++;
            try {
                var attrs = item.textRange.characterAttributes;
                var fontSize = 0;
                try { fontSize = attrs.size || 0; } catch (eSz) {}
                var capturedUniform = false;
                try {
                    if (attrs.fillColor && attrs.fillColor.typename !== 'NoColor') {
                        if (fontSize > 0 && fontSize <= 12 && attrs.fillColor.typename === 'CMYKColor') {
                            var fc = attrs.fillColor;
                            if ((fc.cyan + fc.magenta + fc.yellow) > 10 && fc.black > 40) {
                                inkTracker.richBlackSmallText++;
                            }
                        }
                        captureColorTarget(attrs, 'fillColor', 'fill', true, counts, hist, docMode, seenGradients, inkTracker);
                        capturedUniform = true;
                    }
                } catch (eFill) {}
                try {
                    if (attrs.strokeColor && attrs.strokeColor.typename !== 'NoColor') {
                        captureColorTarget(attrs, 'strokeColor', 'stroke', true, counts, hist, docMode, seenGradients, inkTracker);
                        capturedUniform = true;
                    }
                } catch (eStroke) {}

                if (!capturedUniform && item.textRanges && item.textRanges.length > 0) {
                    var maxChars = Math.min(item.textRanges.length, 400);
                    for (var c = 0; c < maxChars; c++) {
                        var ca = item.textRanges[c].characterAttributes;
                        captureColorTarget(ca, 'fillColor', 'fill', true, counts, hist, docMode, seenGradients, inkTracker);
                        captureColorTarget(ca, 'strokeColor', 'stroke', true, counts, hist, docMode, seenGradients, inkTracker);
                    }
                }
            } catch (eText) {}
        } else if (tn === 'PlacedItem') {
            capturePlacedItem(item, counts);
        } else if (tn === 'RasterItem') {
            counts.raster++;
        } else if (tn === 'SymbolItem') {
            inkTracker.symbolCount++;
        }
    }

    // -------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------
    function scanSelection() {
        try {
            if (!app.documents || app.documents.length === 0) {
                _snapshot = [];
                _placedSnapshot = [];
                return toJSON({ ok: false, error: 'NO_DOCUMENT' });
            }

            var doc = app.activeDocument;
            _docMode = (doc.documentColorSpace === DocumentColorSpace.RGB) ? 'RGB' : 'CMYK';
            var sel = doc.selection;

            _snapshot = [];
            _placedSnapshot = [];
            var counts = {
                fill: 0, stroke: 0, gradient: 0, text: 0, spot: 0,
                placed: 0, raster: 0, missingLinks: 0,
                selectedItems: sel ? sel.length : 0
            };
            var hist = (_docMode === 'RGB')
                ? { master: makeBins(), r: makeBins(), g: makeBins(), b: makeBins() }
                : { master: makeBins(), c: makeBins(), m: makeBins(), y: makeBins(), k: makeBins() };

            var seenGradients = {};
            var inkTracker = {
                maxInk: 0,
                hairlineCount: 0,
                richBlackSmallText: 0,
                symbolCount: 0,
                hasRegistration: false,
                spotNames: [],
                spotNamesMap: {}
            };

            if (sel && sel.length > 0) {
                for (var i = 0; i < sel.length; i++) {
                    traverseItem(sel[i], counts, hist, _docMode, seenGradients, inkTracker);
                }
            }

            var placedMeta = [];
            for (var p = 0; p < _placedSnapshot.length; p++) {
                placedMeta.push({
                    id: _placedSnapshot[p].id,
                    name: _placedSnapshot[p].name,
                    filePath: _placedSnapshot[p].origFilePath,
                    width: _placedSnapshot[p].width,
                    height: _placedSnapshot[p].height,
                    stretched: _placedSnapshot[p].stretched
                });
            }

            return toJSON({
                ok: true,
                docName: doc.name,
                colorMode: _docMode,
                counts: counts,
                totalTargets: _snapshot.length + _placedSnapshot.length,
                maxInk: Math.round(inkTracker.maxInk * 10) / 10,
                preflight: {
                    hairlineCount: inkTracker.hairlineCount,
                    richBlackSmallText: inkTracker.richBlackSmallText,
                    symbolCount: inkTracker.symbolCount,
                    hasRegistration: inkTracker.hasRegistration,
                    spotNames: inkTracker.spotNames,
                    embeddedRasterCount: counts.raster,
                    missingLinks: counts.missingLinks
                },
                histogram: hist,
                placedItems: placedMeta
            });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function applyLUT(payloadStr) {
        try {
            if (!app.documents || app.documents.length === 0) {
                return toJSON({ ok: false, error: 'NO_DOCUMENT' });
            }
            if (_snapshot.length === 0 && _placedSnapshot.length === 0) {
                scanSelection();
            }
            if (_snapshot.length === 0) {
                return toJSON({ ok: true, applied: 0, maxInk: 0 });
            }

            var payload = parseJSON(payloadStr);
            var mode = payload.mode || 'CMYK';
            var targets = payload.targets || { fill: true, stroke: true, gradient: true, text: true, spot: true };
            var luts = payload.luts || {};
            var masterLut = payload.masterLut || luts.k || luts.r;
            var prepress = payload.prepress || {};

            var applied = 0;
            var failedWrites = 0;
            var maxInk = 0;
            var overTilCount = 0;
            var tilLimit = (prepress && prepress.til) ? prepress.til : 400;

            for (var i = 0; i < _snapshot.length; i++) {
                var entry = _snapshot[i];
                var shouldApply = true;

                if (entry.kind === 'gradientStop') {
                    if (!targets.gradient) shouldApply = false;
                    if (entry.role === 'fill' && !targets.fill) shouldApply = false;
                    if (entry.role === 'stroke' && !targets.stroke) shouldApply = false;
                } else {
                    if (entry.kind === 'fill' && !targets.fill) shouldApply = false;
                    if (entry.kind === 'stroke' && !targets.stroke) shouldApply = false;
                }
                if (entry.isText && !targets.text) shouldApply = false;

                var colorData = shouldApply
                    ? transformColorData(entry.original, mode, luts, masterLut, prepress)
                    : entry.original;

                var ink = getInkCoverage(colorData);
                if (ink > maxInk) maxInk = ink;
                if (tilLimit < 400 && ink > tilLimit + 0.5) overTilCount++;

                var newCol = buildColorObject(colorData);
                if (newCol) {
                    try {
                        entry.target[entry.prop] = newCol;
                        if (shouldApply) applied++;
                    } catch (eSet) {
                        failedWrites++;
                    }
                }
            }

            var isStale = (_snapshot.length > 0 && failedWrites === _snapshot.length);
            app.redraw();
            return toJSON({
                ok: true,
                applied: applied,
                stale: isStale,
                maxInk: Math.round(maxInk * 10) / 10,
                overTilCount: overTilCount
            });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function applyPlacedRelinks(payloadStr) {
        try {
            if (!app.documents || app.documents.length === 0 || _placedSnapshot.length === 0) {
                return toJSON({ ok: true, relinked: 0 });
            }
            var list = parseJSON(payloadStr);
            var count = 0;
            for (var i = 0; i < list.length; i++) {
                var req = list[i];
                for (var j = 0; j < _placedSnapshot.length; j++) {
                    if (_placedSnapshot[j].id === req.id) {
                        if (relinkPlacedEntry(_placedSnapshot[j], req.filePath)) count++;
                        break;
                    }
                }
            }
            app.redraw();
            return toJSON({ ok: true, relinked: count });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function restoreOriginal() {
        try {
            if (!app.documents || app.documents.length === 0) {
                return toJSON({ ok: true, restored: 0 });
            }
            var restored = 0;
            for (var i = 0; i < _snapshot.length; i++) {
                var entry = _snapshot[i];
                var origCol = buildColorObject(entry.original);
                if (origCol) {
                    try {
                        entry.target[entry.prop] = origCol;
                        restored++;
                    } catch (e) {}
                }
            }
            for (var p = 0; p < _placedSnapshot.length; p++) {
                var pe = _placedSnapshot[p];
                if (pe.currentFilePath !== pe.origFilePath) {
                    if (relinkPlacedEntry(pe, pe.origFilePath)) restored++;
                }
            }
            app.redraw();
            return toJSON({ ok: true, restored: restored });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function commit() {
        return scanSelection();
    }

    function toggleEdges() {
        try {
            if (!app.documents || app.documents.length === 0) {
                return toJSON({ ok: false, error: 'NO_DOCUMENT' });
            }
            app.executeMenuCommand('edge');
            app.redraw();
            return toJSON({ ok: true });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function getSelectionSignature() {
        try {
            if (!app.documents || app.documents.length === 0) return 'NONE';
            var doc = app.activeDocument;
            var sel = doc.selection;
            var len = sel ? sel.length : 0;
            var mode = (doc.documentColorSpace === DocumentColorSpace.RGB) ? 'RGB' : 'CMYK';
            var firstType = len > 0 && sel[0] ? sel[0].typename : '';
            return doc.name + '|' + mode + '|' + len + '|' + firstType;
        } catch (e) {
            return 'ERR';
        }
    }

    function savePaletteToSwatches() {
        try {
            if (!app.documents || app.documents.length === 0 || _snapshot.length === 0) {
                return toJSON({ ok: false, error: 'NO_TARGETS' });
            }
            var doc = app.activeDocument;
            var grp = doc.swatchGroups.add();
            grp.name = 'Tinta Palette';
            var seen = {};
            var added = 0;

            for (var i = 0; i < _snapshot.length && added < 16; i++) {
                var col;
                try { col = _snapshot[i].target[_snapshot[i].prop]; } catch (e) { continue; }
                var data = cloneColorData(col);
                if (!data || data.type === 'SpotColor') continue;
                var key = '';
                if (data.type === 'CMYKColor') {
                    key = 'C' + Math.round(data.c) + '_M' + Math.round(data.m) + '_Y' + Math.round(data.y) + '_K' + Math.round(data.k);
                } else if (data.type === 'RGBColor') {
                    key = 'R' + Math.round(data.r) + '_G' + Math.round(data.g) + '_B' + Math.round(data.b);
                } else if (data.type === 'GrayColor') {
                    key = 'K' + Math.round(data.gray);
                }
                if (!key || seen[key]) continue;
                seen[key] = true;

                var sw = doc.swatches.add();
                sw.name = 'Tinta ' + key;
                sw.color = buildColorObject(data);
                grp.addSwatch(sw);
                added++;
            }
            return toJSON({ ok: true, added: added });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    return {
        scanSelection: scanSelection,
        applyLUT: applyLUT,
        applyPlacedRelinks: applyPlacedRelinks,
        restoreOriginal: restoreOriginal,
        commit: commit,
        toggleEdges: toggleEdges,
        getSelectionSignature: getSelectionSignature,
        savePaletteToSwatches: savePaletteToSwatches
    };
})();
