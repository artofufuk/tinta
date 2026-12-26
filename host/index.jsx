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
 *
 * ExtendScript reads `a ? b : c ? d : e` as `(a ? b : c) ? d : e`. Put parentheses around a
 * conditional inside another one, or use if; tests/illustrator-host.test.mjs checks this file.
 */

var TintaHost = (function () {
    var HIST_BINS = 64;
    var EPS = 0.01;
    var LUT_SCALE = 1000;        // the panel sends curve values as whole thousandths
    var SCAN_TEXT_SAMPLES = 24;  // characters of a text compared during a scan, which has to be quick
    var MAX_TEXT_SAMPLES = 600;  // and before the first color is written to it
    var MAX_SIGNATURE_ITEMS = 24;
    var MAX_SWATCHES = 16;

    var _docMode = 'CMYK';

    // Colors and links that were changed for the live preview, with their originals. Kept on the
    // global object so that closing and reopening the panel does not lose the originals.
    var _session = $.global.TintaSession;
    if (!_session) {
        _session = { targets: [], placed: [], detached: [] };
        $.global.TintaSession = _session;
    }

    // -------------------------------------------------------------------------
    // Minimal ES3 JSON serializer/parser
    // -------------------------------------------------------------------------
    function jsonEscape(str) {
        return '"' + String(str).replace(/[\\"\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, function (ch) {
            if (ch === '\\' || ch === '"') return '\\' + ch;
            return '\\u' + ('0000' + ch.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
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

    function noDocument() {
        return !app.documents || app.documents.length === 0;
    }

    function clamp(v, lo, hi) {
        if (v > hi) return hi;
        return v >= lo ? v : lo; // also turns NaN into lo
    }

    function hypot2(a, b) {
        return Math.sqrt(a * a + b * b);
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

    /** Total ink of a color: process inks add up, a spot plate counts with its tint. */
    function getInkCoverage(colorData) {
        if (!colorData) return 0;
        if (colorData.type === 'CMYKColor') {
            return colorData.c + colorData.m + colorData.y + colorData.k;
        }
        if (colorData.type === 'GrayColor') {
            return colorData.gray;
        }
        if (colorData.type === 'SpotColor' && !colorData.isRegistration) {
            if (!colorData.isGlobalProcess) return colorData.tint;
            return getInkCoverage(colorData.spotColor) * colorData.tint / 100;
        }
        return 0;
    }

    // -------------------------------------------------------------------------
    // Color Cloning, Pantone/Spot Conversion & Building
    // -------------------------------------------------------------------------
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
            return { type: 'GrayColor', gray: col.gray }; // 0 is white and 100 is black
        }
        if (tn === 'LabColor') {
            return { type: 'LabColor', l: col.l, a: col.a, b: col.b };
        }
        if (tn === 'SpotColor') {
            var sp = col.spot;
            var isRegistration = false;
            var isGlobalProcess = false;
            try { isRegistration = (sp.colorType === ColorModel.REGISTRATION); } catch (eReg) {}
            try { isGlobalProcess = (sp.colorType === ColorModel.PROCESS); } catch (ePro) {}
            return {
                type: 'SpotColor',
                spot: sp,
                name: sp ? sp.name : '',
                tint: col.tint,
                isRegistration: isRegistration,
                isGlobalProcess: isGlobalProcess, // a global process swatch prints on no plate of its own
                spotColor: cloneColorData(sp ? sp.color : null)
            };
        }
        return null;
    }

    /** Equal for equal colors, so that one result can serve every object with that color. */
    function colorKey(data) {
        if (data.type === 'CMYKColor') return 'C' + data.c + '/' + data.m + '/' + data.y + '/' + data.k;
        if (data.type === 'RGBColor') return 'R' + data.r + '/' + data.g + '/' + data.b;
        if (data.type === 'GrayColor') return 'G' + data.gray;
        if (data.type === 'SpotColor') return 'S' + data.tint + '/' + data.name;
        return data.type;
    }

    /** Whether a color read back from the document is the one that was written, give or take rounding. */
    function isSameColor(read, written) {
        if (read.type !== written.type) return true; // the document converted it to its own color space
        if (read.type === 'CMYKColor') {
            return Math.max(Math.abs(read.c - written.c), Math.abs(read.m - written.m),
                Math.abs(read.y - written.y), Math.abs(read.k - written.k)) < 0.51;
        }
        if (read.type === 'RGBColor') {
            return Math.max(Math.abs(read.r - written.r), Math.abs(read.g - written.g), Math.abs(read.b - written.b)) < 0.51;
        }
        if (read.type === 'GrayColor') return Math.abs(read.gray - written.gray) < 0.51;
        if (read.type === 'SpotColor') return read.name === written.name && Math.abs(read.tint - written.tint) < 0.51;
        return false;
    }

    function spotToProcessData(orig, docMode) {
        var t = clamp(orig.tint / 100, 0, 1);
        var sc = orig.spotColor;
        if (!sc) return orig;

        if (sc.type === 'GrayColor') {
            return { type: 'GrayColor', gray: sc.gray * t };
        }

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

    // -------------------------------------------------------------------------
    // RGB <-> CMYK for effects that are defined on RGB values
    // -------------------------------------------------------------------------
    function toRGB(color) {
        if (color.type === 'CMYKColor') {
            var paper = 255 * (1 - color.k / 100);
            return [(1 - color.c / 100) * paper, (1 - color.m / 100) * paper, (1 - color.y / 100) * paper];
        }
        return [color.r, color.g, color.b];
    }

    /**
     * RGB values to CMYK. `black` is the K (0-100) to keep as far as the lightness allows, so
     * that an effect changes the ink amounts without turning the whole CMY build into black.
     * Without it the neutral part goes to K completely.
     */
    function rgbToCMYK(rgb, black) {
        var r = clamp(rgb[0] / 255, 0, 1);
        var g = clamp(rgb[1] / 255, 0, 1);
        var b = clamp(rgb[2] / 255, 0, 1);
        var k = 1 - Math.max(r, g, b);
        if (black !== undefined && black / 100 < k) k = black / 100;
        var paper = 1 - k;
        if (paper < 1e-4) return { type: 'CMYKColor', c: 0, m: 0, y: 0, k: 100 };
        return {
            type: 'CMYKColor',
            c: clamp(1 - r / paper, 0, 1) * 100,
            m: clamp(1 - g / paper, 0, 1) * 100,
            y: clamp(1 - b / paper, 0, 1) * 100,
            k: k * 100
        };
    }

    /**
     * Run an effect on the RGB values of a process color and return a color of the same kind.
     * `blackChange` (0-1) is how far the effect replaces the color, and its K with it.
     */
    function adjustRGB(color, effect, blackChange) {
        var before = toRGB(color);
        var after = effect([before[0], before[1], before[2]]);
        var change = Math.max(Math.abs(after[0] - before[0]), Math.abs(after[1] - before[1]), Math.abs(after[2] - before[2]));
        if (change < 1e-6) return color;
        if (color.type === 'RGBColor') {
            return { type: 'RGBColor', r: clamp(after[0], 0, 255), g: clamp(after[1], 0, 255), b: clamp(after[2], 0, 255) };
        }
        var black = color.k;
        if (blackChange) {
            var fullBlack = 100 - Math.max(clamp(after[0], 0, 255), clamp(after[1], 0, 255), clamp(after[2], 0, 255)) / 2.55;
            black += (fullBlack - black) * blackChange;
        }
        return rgbToCMYK(after, black);
    }

    function luma(rgb) {
        return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    }

    // -------------------------------------------------------------------------
    // Curves
    // -------------------------------------------------------------------------
    function makeCurve(lut, scale) {
        if (!lut) return null;
        var values = [];
        var last = lut.length - 1;
        var isIdentity = true;
        var isStepped = true;
        for (var i = 0; i <= last; i++) {
            var v = lut[i] / scale;
            values.push(v);
            if (Math.abs(v - i / last) > 0.51 / scale) isIdentity = false;
            if (Math.abs(v * 20 - Math.round(v * 20)) > 1e-6) isStepped = false;
        }
        return { values: values, last: last, isIdentity: isIdentity, isStepped: isStepped };
    }

    /** Value of a curve at x (0-1). A 5% step curve is not interpolated: its values are the clean steps. */
    function sampleCurve(curve, x) {
        x = clamp(x, 0, 1);
        if (curve.isIdentity) return x;
        var pos = x * curve.last;
        if (curve.isStepped) return curve.values[Math.round(pos)];
        var i0 = Math.floor(pos);
        if (i0 >= curve.last) return curve.values[curve.last];
        var frac = pos - i0;
        return curve.values[i0] * (1 - frac) + curve.values[i0 + 1] * frac;
    }

    /** A gray object follows K in CMYK mode and, as lightness, the composite curve in RGB mode. */
    function applyCurvesToGray(gray, grade) {
        if (grade.mode === 'RGB') return (1 - sampleCurve(grade.master, 1 - gray / 100)) * 100;
        return sampleCurve(grade.k || grade.master, gray / 100) * 100;
    }

    function applyCurves(color, grade) {
        if (color.type === 'GrayColor') {
            return { type: 'GrayColor', gray: applyCurvesToGray(color.gray, grade) };
        }
        if (color.type === 'CMYKColor' && grade.mode === 'CMYK') {
            return {
                type: 'CMYKColor',
                c: sampleCurve(grade.c || grade.master, color.c / 100) * 100,
                m: sampleCurve(grade.m || grade.master, color.m / 100) * 100,
                y: sampleCurve(grade.y || grade.master, color.y / 100) * 100,
                k: sampleCurve(grade.k || grade.master, color.k / 100) * 100
            };
        }
        if (grade.mode === 'RGB') {
            return adjustRGB(color, function (rgb) {
                return [
                    sampleCurve(grade.r || grade.master, rgb[0] / 255) * 255,
                    sampleCurve(grade.g || grade.master, rgb[1] / 255) * 255,
                    sampleCurve(grade.b || grade.master, rgb[2] / 255) * 255
                ];
            });
        }
        // An RGB color under CMYK curves
        var ink = applyCurves(rgbToCMYK(toRGB(color)), grade);
        var out = toRGB(ink);
        return { type: 'RGBColor', r: out[0], g: out[1], b: out[2] };
    }

    /** Photoshop luminosity blend: the composite curve moves the lightness, hue and chroma stay. */
    function applyLuminosityCurve(color, grade) {
        if (grade.master.isIdentity) return color;
        if (color.type === 'GrayColor') {
            return { type: 'GrayColor', gray: applyCurvesToGray(color.gray, { mode: grade.mode, master: grade.master }) };
        }
        return adjustRGB(color, function (rgb) {
            var y0 = luma(rgb);
            var y1 = (grade.mode === 'CMYK')
                ? 255 - sampleCurve(grade.master, 1 - y0 / 255) * 255
                : sampleCurve(grade.master, y0 / 255) * 255;
            var i;
            for (i = 0; i < 3; i++) rgb[i] += y1 - y0;
            var mn = Math.min(rgb[0], rgb[1], rgb[2]);
            var mx = Math.max(rgb[0], rgb[1], rgb[2]);
            if (mn < 0 && y1 > mn) {
                for (i = 0; i < 3; i++) rgb[i] = y1 + (rgb[i] - y1) * y1 / (y1 - mn);
            }
            if (mx > 255 && mx > y1) {
                for (i = 0; i < 3; i++) rgb[i] = y1 + (rgb[i] - y1) * (255 - y1) / (mx - y1);
            }
            return rgb;
        });
    }

    // -------------------------------------------------------------------------
    // Effects, with the math, order and constants of the photo engine
    // (client/js/raster-engine.js and core/src/pixel_pipeline.cpp)
    // -------------------------------------------------------------------------
    function tuneRGB(rgb, grade) {
        var y, w, f, i;
        var ft = grade.fineTune;
        if (ft.temp || ft.tint) {
            y = 2 * luma(rgb) / 255 - 1;
            w = 1 - y * y;
            rgb[0] += (ft.temp * 36 + ft.tint * 14) * w;
            rgb[1] -= ft.tint * 28 * w;
            rgb[2] += (ft.tint * 14 - ft.temp * 36) * w;
        }
        if (ft.vibrance || ft.saturation) {
            y = luma(rgb);
            var mx = Math.max(rgb[0], rgb[1], rgb[2]);
            var current = mx > 0 ? (mx - Math.min(rgb[0], rgb[1], rgb[2])) / mx : 0;
            var skinGuard = (rgb[0] > rgb[1] && rgb[1] > rgb[2]) ? 0.65 : 1;
            f = 1 + ft.saturation + ft.vibrance * (1 - current) * skinGuard;
            for (i = 0; i < 3; i++) rgb[i] = y + (rgb[i] - y) * f;
        }
        if (grade.hue) {
            var m = grade.hue;
            return [
                m[0] * rgb[0] + m[1] * rgb[1] + m[2] * rgb[2],
                m[2] * rgb[0] + m[0] * rgb[1] + m[1] * rgb[2],
                m[1] * rgb[0] + m[2] * rgb[1] + m[0] * rgb[2]
            ];
        }
        return rgb;
    }

    function toneRGB(rgb, grade) {
        var y, i;
        var sp = grade.splitTone;
        if (sp) {
            y = clamp(luma(rgb) / 255, 0, 1);
            var low = Math.max(0, 1 - y * 2);
            var high = Math.max(0, y * 2 - 1);
            var ws = low * low * sp.shadow;
            var wh = high * high * sp.highlight;
            for (i = 0; i < 3; i++) rgb[i] = rgb[i] * (1 - ws - wh) + 255 * (sp.shRgb[i] * ws + sp.hiRgb[i] * wh);
        }
        var w = grade.wheels;
        if (w) {
            y = clamp(luma(rgb) / 255, 0, 1);
            var lift = (1 - y) * (1 - y) * 85;
            var gamma = 4 * y * (1 - y) * 75;
            var gain = y * y * 85;
            for (i = 0; i < 3; i++) rgb[i] += w.lift[i] * lift + w.gamma[i] * gamma + w.gain[i] * gain;
        }
        return rgb;
    }

    /** Adobe-style black and white: press-safe pure K for CMYK, equal channels for RGB. */
    function toBlackWhite(color) {
        var rgb = toRGB(color);
        var gray = clamp(0.30 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2], 0, 255);
        if (color.type === 'CMYKColor') return { type: 'CMYKColor', c: 0, m: 0, y: 0, k: 100 - gray / 2.55 };
        return { type: 'RGBColor', r: gray, g: gray, b: gray };
    }

    /** Selective Color: CMYK colors take the ink deltas directly, RGB colors their RGB equivalent. */
    function applySelectiveColor(color, ranges) {
        var rgb = toRGB(color);
        var r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255;
        var mx = Math.max(r, g, b);
        var mn = Math.min(r, g, b);
        var weights = {
            reds: r - Math.max(g, b),
            yellows: Math.min(r, g) - b,
            greens: g - Math.max(r, b),
            cyans: Math.min(g, b) - r,
            blues: b - Math.max(r, g),
            magentas: Math.min(r, b) - g,
            whites: mn,
            blacks: 1 - mx,
            neutrals: 1 - (Math.abs(mx - 0.5) + Math.abs(mn - 0.5))
        };
        var c = 0, m = 0, y = 0, k = 0;
        for (var name in weights) {
            if (weights.hasOwnProperty(name) && weights[name] > 0 && ranges[name]) {
                c += (ranges[name].c || 0) * weights[name];
                m += (ranges[name].m || 0) * weights[name];
                y += (ranges[name].y || 0) * weights[name];
                k += (ranges[name].k || 0) * weights[name];
            }
        }
        if (!c && !m && !y && !k) return color;
        if (color.type === 'CMYKColor') {
            return {
                type: 'CMYKColor',
                c: clamp(color.c + c, 0, 100),
                m: clamp(color.m + m, 0, 100),
                y: clamp(color.y + y, 0, 100),
                k: clamp(color.k + k, 0, 100)
            };
        }
        return {
            type: 'RGBColor',
            r: clamp(rgb[0] - (c + k) * 2.55, 0, 255),
            g: clamp(rgb[1] - (m + k) * 2.55, 0, 255),
            b: clamp(rgb[2] - (y + k) * 2.55, 0, 255)
        };
    }

    function gradientMapRGB(rgb, gm) {
        var y = clamp(luma(rgb) / 255, 0, 1);
        if (gm.reverse) y = 1 - y;
        var low = Math.min(1, y * 2);       // c0 -> c1 over the darker half
        var high = Math.max(0, y * 2 - 1);  // c1 -> c2 over the lighter half
        for (var i = 0; i < 3; i++) {
            var mapped = gm.c0[i] + (gm.c1[i] - gm.c0[i]) * low + (gm.c2[i] - gm.c1[i]) * high;
            rgb[i] = rgb[i] * (1 - gm.mix) + mapped * gm.mix;
        }
        return rgb;
    }

    function softProofRGB(rgb) {
        var y = luma(rgb);
        return [
            12 + (y + (rgb[0] - y) * 0.86) * 0.93,
            12 + (y + (rgb[1] - y) * 0.82) * 0.93,
            14 + (y + (rgb[2] - y) * 0.78) * 0.91
        ];
    }

    // -------------------------------------------------------------------------
    // Grade: the panel payload turned into settings once per apply
    // -------------------------------------------------------------------------
    function readGrade(payload) {
        var pre = payload.prepress || {};
        var luts = payload.luts || {};
        var scale = payload.lutScale || LUT_SCALE;
        var ft = pre.fineTune || {};
        var grade = {
            mode: (payload.mode === 'RGB') ? 'RGB' : 'CMYK',
            targets: payload.targets || { fill: true, stroke: true, gradient: true, text: true },
            master: makeCurve(payload.masterLut || luts.k || luts.r, scale),
            luminosityOnly: !!ft.luminosityOnly,
            fineTune: {
                temp: (ft.temp || 0) / 100, tint: (ft.tint || 0) / 100,
                vibrance: (ft.vibrance || 0) / 100, saturation: (ft.saturation || 0) / 100
            },
            blackWhite: !!pre.bwEnabled,
            softProof: !!pre.softProofCmyk,
            spotMode: pre.spotMode || 'tint',
            protectPureK: !!pre.protectPureK,
            protectWhite: !!pre.protectWhite,
            til: (pre.autoClampTil && pre.til > 0 && pre.til < 400) ? pre.til : 0,
            maxK: pre.maxK || 100,
            inkLimit: pre.til || 400
        };
        var channels = ['r', 'g', 'b', 'c', 'm', 'y', 'k'];
        for (var i = 0; i < channels.length; i++) {
            grade[channels[i]] = makeCurve(luts[channels[i]], scale);
        }

        if (Math.abs(pre.hueShift || 0) > 0.5) {
            var rad = pre.hueShift * Math.PI / 180;
            var third = (1 - Math.cos(rad)) / 3;
            var sine = Math.sin(rad) / Math.sqrt(3);
            grade.hue = [Math.cos(rad) + third, third - sine, third + sine]; // rotation around the gray axis
        }
        var sp = pre.splitTone;
        if (sp && sp.enabled && (sp.shadowSat > 0 || sp.highlightSat > 0) && sp.shRgb && sp.hiRgb) {
            grade.splitTone = {
                shadow: (sp.shadowSat || 0) / 100 * 0.42, highlight: (sp.highlightSat || 0) / 100 * 0.42,
                shRgb: sp.shRgb, hiRgb: sp.hiRgb
            };
        }
        var w = pre.wheels;
        if (w) {
            grade.wheels = {
                lift: [w.lR || 0, w.lG || 0, w.lB || 0],
                gamma: [w.gR || 0, w.gG || 0, w.gB || 0],
                gain: [w.hR || 0, w.hG || 0, w.hB || 0]
            };
        }
        if (pre.selectiveColor && pre.selectiveColor.active && pre.selectiveColor.ranges) {
            grade.selective = pre.selectiveColor.ranges;
        }
        var gm = pre.gradientMap;
        if (gm && gm.enabled && gm.mix > 0 && gm.c0 && gm.c1 && gm.c2) {
            grade.gradientMap = { reverse: !!gm.reverse, mix: clamp(gm.mix / 100, 0, 1), c0: gm.c0, c1: gm.c1, c2: gm.c2 };
        }

        var f = grade.fineTune;
        grade.hasTune = !!(f.temp || f.tint || f.vibrance || f.saturation || grade.hue);
        grade.hasTone = !!(grade.splitTone || grade.wheels);
        // Effects that can give a gray object a color, which a GrayColor cannot hold
        grade.colorsGray = !!(f.temp || f.tint || grade.hasTone || grade.selective || grade.gradientMap || grade.softProof);
        return grade;
    }

    function transformSpot(orig, grade) {
        var tint = orig.tint / 100;
        return {
            type: 'SpotColor',
            spot: orig.spot,
            name: orig.name,
            tint: (grade.mode === 'RGB') ? (1 - sampleCurve(grade.master, 1 - tint)) * 100 : sampleCurve(grade.master, tint) * 100,
            isRegistration: false,
            isGlobalProcess: orig.isGlobalProcess,
            spotColor: orig.spotColor
        };
    }

    function transformColorData(orig, grade) {
        var color = orig;

        // 1. Pantone / SpotColor handling
        if (color.type === 'SpotColor') {
            if (color.isRegistration || grade.spotMode === 'protect') return orig;
            if (grade.spotMode !== 'process') return transformSpot(color, grade);
            color = spotToProcessData(color, _docMode);
            if (color.type === 'SpotColor') return orig;
        }
        if (color.type !== 'CMYKColor' && color.type !== 'RGBColor' && color.type !== 'GrayColor') return orig;

        // 2. Pure White & Pure K guards
        if (grade.protectWhite && isPureWhite(color)) return color;
        if (isProtectedPureK(color, grade.protectPureK)) return color;

        // 3. Curves
        color = grade.luminosityOnly ? applyLuminosityCurve(color, grade) : applyCurves(color, grade);

        // 4. Effects
        if (color.type === 'GrayColor') {
            if (!grade.colorsGray) return color;
            var light = 255 - color.gray * 2.55;
            color = (_docMode === 'RGB')
                ? { type: 'RGBColor', r: light, g: light, b: light }
                : { type: 'CMYKColor', c: 0, m: 0, y: 0, k: color.gray };
        }
        if (grade.hasTune) color = adjustRGB(color, function (rgb) { return tuneRGB(rgb, grade); });
        if (grade.blackWhite) color = toBlackWhite(color);
        if (grade.hasTone) color = adjustRGB(color, function (rgb) { return toneRGB(rgb, grade); });
        if (grade.selective) color = applySelectiveColor(color, grade.selective);
        if (grade.gradientMap) {
            color = adjustRGB(color, function (rgb) { return gradientMapRGB(rgb, grade.gradientMap); }, grade.gradientMap.mix);
        }
        if (grade.softProof) color = adjustRGB(color, softProofRGB);

        // 5. Total Ink Limit (TIL) enforcement for CMYK
        if (grade.til && color.type === 'CMYKColor') color = enforceTIL(color, grade.til, grade.maxK);
        return color;
    }

    // -------------------------------------------------------------------------
    // Histogram Helpers
    // -------------------------------------------------------------------------
    function makeBins() {
        var b = [];
        for (var i = 0; i < HIST_BINS; i++) b.push(0);
        return b;
    }

    function makeHistogram() {
        if (_docMode === 'RGB') return { master: makeBins(), r: makeBins(), g: makeBins(), b: makeBins() };
        return { master: makeBins(), c: makeBins(), m: makeBins(), y: makeBins(), k: makeBins() };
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
    // Selection Traversal
    // -------------------------------------------------------------------------

    /** Key of an item that survives a new scan; null before Illustrator 2020, which has no uuid. */
    function itemKey(item) {
        try { return item.uuid ? String(item.uuid) : null; } catch (e) { return null; }
    }

    /**
     * Remember a color the panel may change. A color that still carries an earlier preview keeps
     * the original from before that preview.
     */
    function addTarget(scan, entry, data) {
        entry.original = data;
        entry.written = null; // last color written over the original, null while it is untouched
        var earlier = entry.key ? scan.carried['$' + entry.key] : null;
        if (earlier) {
            earlier.isAdopted = true;
            if (isSameColor(data, earlier.written)) {
                entry.original = earlier.original;
                entry.written = earlier.written;
            }
        }
        _session.targets.push(entry);
        addSampleToHistogram(scan.hist, data, _docMode);
        scan.maxInk = Math.max(scan.maxInk, getInkCoverage(data));
    }

    function noteSpot(scan, data) {
        if (data.isRegistration) {
            scan.hasRegistration = true;
        } else if (!data.isGlobalProcess) {
            scan.counts.spot++;
            if (data.name && !scan.spotNamesSeen['$' + data.name]) {
                scan.spotNamesSeen['$' + data.name] = true;
                scan.spotNames.push(data.name);
            }
        }
    }

    /**
     * Capture the fill or stroke color of a path or of text attributes. `isCounted` is false
     * for the later characters of a text, which counts as one object. Gives true when there
     * was a color.
     */
    function captureColor(scan, target, prop, kind, isText, key, isCounted) {
        var col;
        try { col = target[prop]; } catch (e) { return false; }
        if (!col || !col.typename || col.typename === 'NoColor') return false;

        if (col.typename === 'GradientColor') {
            captureGradient(scan, col.gradient, kind, isText, isCounted);
            return true;
        }
        var data = cloneColorData(col);
        if (!data) return false;
        if (isCounted) scan.counts[kind]++;
        if (data.type === 'SpotColor' && isCounted) noteSpot(scan, data);
        addTarget(scan, { kind: kind, role: kind, isText: isText, target: target, prop: prop, key: key && key + '|' + prop }, data);
        return true;
    }

    function captureGradient(scan, gradient, kind, isText, isCounted) {
        if (!gradient) return;
        if (isCounted) scan.counts.gradient++;
        if (scan.gradientsSeen['$' + gradient.name]) return;
        scan.gradientsSeen['$' + gradient.name] = true;

        var stops = gradient.gradientStops;
        for (var s = 0; s < stops.length; s++) {
            var data = cloneColorData(stops[s].color);
            if (!data) continue;
            if (data.type === 'SpotColor') noteSpot(scan, data);
            addTarget(scan, {
                kind: 'gradientStop', role: kind, isText: isText, target: stops[s], prop: 'color',
                key: scan.docName + '|' + gradient.name + '|' + s
            }, data);
        }
    }

    function hasOneColor(chars, prop, maxSamples) {
        var step = Math.max(1, Math.ceil(chars.length / maxSamples));
        var first = null;
        for (var i = 0; i < chars.length; i += step) {
            var key = 'none';
            try {
                var col = chars[i].characterAttributes[prop];
                if (col && col.typename === 'GradientColor') key = 'gradient ' + col.gradient.name;
                else if (col && col.typename && col.typename !== 'NoColor') key = colorKey(cloneColorData(col) || { type: col.typename });
            } catch (e) {}
            if (first === null) first = key;
            if (key !== first) return false;
        }
        return true;
    }

    function captureCharacters(scan, chars, prop, kind, key) {
        var isFirst = true;
        for (var i = 0; i < chars.length; i++) {
            try {
                var charKey = key && key + '#' + i;
                if (captureColor(scan, chars[i].characterAttributes, prop, kind, true, charKey, isFirst)) isFirst = false;
            } catch (e) {}
        }
    }

    /**
     * A text range reports one color even when its characters differ, and writing to it would
     * give all of them that color. So a text with several colors is captured per character.
     */
    function captureText(scan, range, key) {
        scan.counts.text++;
        var attrs = range.characterAttributes;
        try {
            var fill = attrs.fillColor;
            if (attrs.size > 0 && attrs.size <= 12 && fill.typename === 'CMYKColor' &&
                fill.cyan + fill.magenta + fill.yellow > 10 && fill.black > 40) {
                scan.richBlackSmallText++;
            }
        } catch (eSize) {}

        var chars = [];
        try { chars = range.characters; } catch (eChars) {}

        var props = ['fillColor', 'strokeColor'];
        for (var p = 0; p < props.length; p++) {
            var kind = (p === 0) ? 'fill' : 'stroke';
            if (chars.length > 1 && !hasOneColor(chars, props[p], SCAN_TEXT_SAMPLES)) {
                captureCharacters(scan, chars, props[p], kind, key);
                continue;
            }
            var before = _session.targets.length;
            captureColor(scan, attrs, props[p], kind, true, key, true);
            if (chars.length > SCAN_TEXT_SAMPLES && _session.targets.length === before + 1) {
                _session.targets[before].uncheckedChars = chars;
            }
        }
    }

    /** Look closely at long texts before the first write, and split those with several colors after all. */
    function checkLongTexts() {
        var checked = [];
        var all = _session.targets;
        for (var i = 0; i < all.length; i++) {
            var entry = all[i];
            var chars = entry.uncheckedChars;
            entry.uncheckedChars = null;
            if (!chars || entry.written || entry.kind === 'gradientStop' || hasOneColor(chars, entry.prop, MAX_TEXT_SAMPLES)) {
                checked.push(entry);
                continue;
            }
            _session.targets = checked; // captured characters are added here
            captureCharacters(beginCapture(), chars, entry.prop, entry.kind, entry.key && entry.key.split('|')[0]);
        }
        _session.targets = checked;
    }

    function traverseItem(scan, item) {
        if (!item) return;
        try { if (item.locked || item.hidden || item.editable === false) return; } catch (e) {}

        var i;
        var tn = item.typename;
        if (tn === 'PathItem') {
            var key = itemKey(item);
            if (item.filled) captureColor(scan, item, 'fillColor', 'fill', false, key, true);
            if (item.stroked) {
                if (item.strokeWidth > 0 && item.strokeWidth < 0.25) scan.hairlineCount++;
                captureColor(scan, item, 'strokeColor', 'stroke', false, key, true);
            }
        } else if (tn === 'CompoundPathItem') {
            for (i = 0; i < item.pathItems.length; i++) traverseItem(scan, item.pathItems[i]);
        } else if (tn === 'GroupItem') {
            for (i = 0; i < item.pageItems.length; i++) traverseItem(scan, item.pageItems[i]);
        } else if (tn === 'TextFrame') {
            try { captureText(scan, item.textRange, itemKey(item)); } catch (eText) {}
        } else if (tn === 'TextRange') {
            try { captureText(scan, item, null); } catch (eRange) {}
        } else if (tn === 'PlacedItem') {
            capturePlacedItem(scan, item);
        } else if (tn === 'RasterItem') {
            scan.counts.raster++;
        } else if (tn === 'SymbolItem') {
            scan.symbolCount++;
        }
    }

    // -------------------------------------------------------------------------
    // PlacedItem (Linked Photo) Snapshot & Geometry-Preserving Relink
    // -------------------------------------------------------------------------

    /** Temporary previews of the photo engine, which are deleted later and must not stay linked. */
    function isPreviewFile(filePath) {
        return /(^|[\/\\])tinta_prev_[^\/\\]*\.png$/.test(filePath);
    }

    function capturePlacedItem(scan, item) {
        var key = itemKey(item);
        var earlier = key ? scan.carried['$' + key + '|file'] : null;
        var file = null;
        try { file = item.file; } catch (e) {}
        var filePath = file ? file.fsName : null;
        var original = file;
        if (earlier && (!file || !file.exists || filePath === earlier.currentFilePath)) {
            earlier.isAdopted = true;
            original = new File(earlier.origFilePath);
            filePath = earlier.currentFilePath;
        }
        if (!original || !original.exists) {
            scan.counts.missingLinks++;
            return;
        }
        var m = item.matrix;
        var sx = hypot2(m.mValueA, m.mValueB);
        var sy = hypot2(m.mValueC, m.mValueD);
        scan.counts.placed++;
        _session.placed.push({
            id: 'p_' + _session.placed.length,
            key: key && key + '|file',
            item: item,
            name: original.displayName || original.name,
            origFilePath: original.fsName,
            currentFilePath: filePath,
            width: item.width,
            height: item.height,
            stretched: sx > 1e-4 && sy > 1e-4 && Math.abs(sx - sy) / Math.max(sx, sy) > 0.02
        });
    }

    /** Placement of a photo: its matrix, the untransformed size of the file, and its bounds. */
    function readGeometry(item) {
        var m = item.matrix;
        var g = {
            a: m.mValueA, b: m.mValueB, c: m.mValueC, d: m.mValueD,
            fileWidth: 0, fileHeight: 0,
            left: item.position[0], top: item.position[1],
            width: item.width, height: item.height
        };
        try {
            var box = item.boundingBox;
            g.fileWidth = Math.abs(box[2] - box[0]);
            g.fileHeight = Math.abs(box[3] - box[1]);
        } catch (e) {}
        return g;
    }

    /**
     * Put a relinked photo back where it was. A preview has fewer pixels than the photo, so
     * whether Illustrator kept the matrix or the bounds, the other one may have changed.
     */
    function restoreGeometry(item, before) {
        var now = readGeometry(item);
        var det = now.a * now.d - now.b * now.c;
        if (before.fileWidth > 0 && before.fileHeight > 0 && now.fileWidth > 0 && now.fileHeight > 0 && Math.abs(det) > 1e-12) {
            // The matrix that shows the new file at the old size, and the step from the current one to it
            var fx = before.fileWidth / now.fileWidth;
            var fy = before.fileHeight / now.fileHeight;
            var a = before.a * fx, b = before.b * fx, c = before.c * fy, d = before.d * fy;
            var step = app.getIdentityMatrix();
            step.mValueA = (a * now.d - c * now.b) / det;
            step.mValueB = (b * now.d - d * now.b) / det;
            step.mValueC = (c * now.a - a * now.c) / det;
            step.mValueD = (d * now.a - b * now.c) / det;
            var off = Math.max(Math.abs(step.mValueA - 1), Math.abs(step.mValueB), Math.abs(step.mValueC), Math.abs(step.mValueD - 1));
            if (off > 1e-4) item.transform(step, true, true, true, true, 100, Transformation.CENTER);
        }
        // Whatever the file reports about itself, the bounds have to match in the end
        if (item.width > 0 && item.height > 0 && before.width > 0 && before.height > 0) {
            var rx = before.width / item.width;
            var ry = before.height / item.height;
            if (Math.abs(rx - 1) > 0.002 || Math.abs(ry - 1) > 0.002) {
                item.resize(rx * 100, ry * 100, true, true, true, true, 100, Transformation.CENTER);
            }
        }
        var pos = item.position;
        if (Math.abs(pos[0] - before.left) > 0.01 || Math.abs(pos[1] - before.top) > 0.01) {
            item.position = [before.left, before.top];
        }
    }

    function relinkPlacedEntry(entry, filePath) {
        if (entry.currentFilePath === filePath) return true;
        var newFile = new File(filePath);
        if (!newFile.exists) return false;

        var prevUI = app.userInteractionLevel;
        app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
        try {
            var before = readGeometry(entry.item);
            entry.item.file = newFile;
            entry.currentFilePath = filePath;
            restoreGeometry(entry.item, before);
            return true;
        } catch (e) {
            return false;
        } finally {
            app.userInteractionLevel = prevUI;
        }
    }

    // -------------------------------------------------------------------------
    // Session: what the live preview changed and has not committed
    // -------------------------------------------------------------------------
    function writeColor(entry, color) {
        try {
            entry.target[entry.prop] = color;
            return true;
        } catch (e) {
            return false;
        }
    }

    function restoreTarget(entry) {
        if (!entry.written) return false;
        var isRestored = writeColor(entry, buildColorObject(entry.original));
        entry.written = null;
        return isRestored;
    }

    function restorePlaced(entry) {
        return entry.currentFilePath !== entry.origFilePath && relinkPlacedEntry(entry, entry.origFilePath);
    }

    function restoreEntry(entry) {
        return entry.item ? restorePlaced(entry) : restoreTarget(entry);
    }

    /** What one pass over the selection collects. */
    function beginCapture() {
        return {
            carried: {},
            docName: '',
            counts: {
                fill: 0, stroke: 0, gradient: 0, text: 0, spot: 0,
                placed: 0, raster: 0, missingLinks: 0, selectedItems: 0
            },
            hist: makeHistogram(),
            gradientsSeen: {},
            spotNamesSeen: {},
            spotNames: [],
            maxInk: 0, hairlineCount: 0, richBlackSmallText: 0, symbolCount: 0,
            hasRegistration: false
        };
    }

    /** Start a scan: changed colors and links are carried over with their originals. */
    function beginScan() {
        var scan = beginCapture();
        var changed = _session.detached;
        var i;
        for (i = 0; i < _session.targets.length; i++) {
            if (_session.targets[i].written) changed.push(_session.targets[i]);
        }
        for (i = 0; i < _session.placed.length; i++) {
            if (_session.placed[i].currentFilePath !== _session.placed[i].origFilePath) changed.push(_session.placed[i]);
        }
        for (i = 0; i < changed.length; i++) {
            changed[i].isAdopted = false;
            if (changed[i].key) scan.carried['$' + changed[i].key] = changed[i];
            else restoreEntry(changed[i]); // cannot be recognized again, so it goes back now
        }
        _session.targets = [];
        _session.placed = [];
        _session.detached = [];
        return scan;
    }

    /** Changed objects outside the new selection stay known, so that Cancel still restores them. */
    function endScan(scan) {
        for (var key in scan.carried) {
            if (scan.carried.hasOwnProperty(key) && !scan.carried[key].isAdopted) _session.detached.push(scan.carried[key]);
        }
    }

    // -------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------
    function scanSelection() {
        try {
            if (noDocument()) return toJSON({ ok: false, error: 'NO_DOCUMENT' });

            var doc = app.activeDocument;
            _docMode = (doc.documentColorSpace === DocumentColorSpace.RGB) ? 'RGB' : 'CMYK';
            var sel = doc.selection;
            var scan = beginScan();
            scan.docName = doc.name;

            try {
                if (sel && sel.typename === 'TextRange') {
                    scan.counts.selectedItems = 1;
                    traverseItem(scan, sel);
                } else if (sel) {
                    scan.counts.selectedItems = sel.length;
                    for (var i = 0; i < sel.length; i++) traverseItem(scan, sel[i]);
                }
            } finally {
                endScan(scan);
            }

            var placedMeta = [];
            for (var p = 0; p < _session.placed.length; p++) {
                var placed = _session.placed[p];
                placedMeta.push({
                    id: placed.id, name: placed.name, filePath: placed.origFilePath,
                    width: placed.width, height: placed.height, stretched: placed.stretched
                });
            }

            return toJSON({
                ok: true,
                docName: doc.name,
                colorMode: _docMode,
                counts: scan.counts,
                totalTargets: _session.targets.length + _session.placed.length,
                maxInk: Math.round(scan.maxInk * 10) / 10,
                preflight: {
                    hairlineCount: scan.hairlineCount,
                    richBlackSmallText: scan.richBlackSmallText,
                    symbolCount: scan.symbolCount,
                    hasRegistration: scan.hasRegistration,
                    spotNames: scan.spotNames,
                    embeddedRasterCount: scan.counts.raster,
                    missingLinks: scan.counts.missingLinks
                },
                histogram: scan.hist,
                placedItems: placedMeta
            });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function isTargeted(entry, targets) {
        if (entry.isText && !targets.text) return false;
        if (entry.kind === 'gradientStop' && !targets.gradient) return false;
        return !!targets[entry.role];
    }

    function applyLUT(payloadStr) {
        try {
            if (noDocument()) return toJSON({ ok: false, error: 'NO_DOCUMENT' });
            if (_session.targets.length === 0 && _session.placed.length === 0) scanSelection();
            if (_session.targets.length === 0) return toJSON({ ok: true, applied: 0, maxInk: 0 });
            checkLongTexts();

            var grade = readGrade(parseJSON(payloadStr));
            var results = {}; // objects of one color share one result
            var applied = 0, attempted = 0, failed = 0, maxInk = 0, overTilCount = 0;

            for (var i = 0; i < _session.targets.length; i++) {
                var entry = _session.targets[i];
                var isOn = isTargeted(entry, grade.targets);
                var key = (isOn ? 'on ' : 'off ') + colorKey(entry.original);
                var result = results[key];
                if (!result) {
                    var data = isOn ? transformColorData(entry.original, grade) : entry.original;
                    result = {
                        data: data,
                        ink: getInkCoverage(data),
                        color: buildColorObject(data),
                        isOriginal: colorKey(data) === colorKey(entry.original)
                    };
                    results[key] = result;
                }
                maxInk = Math.max(maxInk, result.ink);
                if (grade.inkLimit < 400 && result.ink > grade.inkLimit + 0.5) overTilCount++;

                // An object that never changed and does not change now needs no write
                if (!result.color || (result.isOriginal && !entry.written)) {
                    if (isOn) applied++;
                    continue;
                }
                attempted++;
                if (writeColor(entry, result.color)) {
                    entry.written = result.isOriginal ? null : result.data;
                    if (isOn) applied++;
                } else {
                    failed++;
                }
            }

            if (attempted > failed) app.redraw();
            return toJSON({
                ok: true,
                applied: applied,
                stale: attempted > 0 && failed === attempted,
                maxInk: Math.round(maxInk * 10) / 10,
                overTilCount: overTilCount
            });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function applyPlacedRelinks(payloadStr) {
        try {
            if (noDocument() || _session.placed.length === 0) return toJSON({ ok: true, relinked: 0 });
            var list = parseJSON(payloadStr);
            var count = 0;
            for (var i = 0; i < list.length; i++) {
                for (var j = 0; j < _session.placed.length; j++) {
                    if (_session.placed[j].id === list[i].id) {
                        if (relinkPlacedEntry(_session.placed[j], list[i].filePath)) count++;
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
            if (noDocument()) return toJSON({ ok: true, restored: 0 });
            var restored = 0;
            var changed = _session.targets.concat(_session.placed, _session.detached);
            for (var i = 0; i < changed.length; i++) {
                if (restoreEntry(changed[i])) restored++;
            }
            _session.detached = [];
            app.redraw();
            return toJSON({ ok: true, restored: restored });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    /** Keep the changes and scan again, with the new colors and files as the originals. */
    function commit() {
        try {
            // A photo without a full-resolution result still links to its preview: put it back
            var placed = _session.placed.concat(_session.detached);
            for (var i = 0; i < placed.length; i++) {
                if (placed[i].item && isPreviewFile(placed[i].currentFilePath)) restorePlaced(placed[i]);
            }
        } catch (e) {}
        _session.targets = [];
        _session.placed = [];
        _session.detached = [];
        return scanSelection();
    }

    function toggleEdges() {
        try {
            if (noDocument()) return toJSON({ ok: false, error: 'NO_DOCUMENT' });
            app.executeMenuCommand('edge');
            app.redraw();
            return toJSON({ ok: true });
        } catch (err) {
            return toJSON({ ok: false, error: String(err) });
        }
    }

    function describeItem(item) {
        var parts = [item.typename, itemKey(item) || ''];
        try {
            var b = item.geometricBounds;
            parts.push(Math.round(b[0]), Math.round(b[1]), Math.round(b[2]), Math.round(b[3]));
        } catch (eBounds) {}
        try {
            if (item.typename === 'PathItem') {
                parts.push(item.filled ? colorKey(cloneColorData(item.fillColor) || { type: item.fillColor.typename }) : '-');
                parts.push(item.stroked ? colorKey(cloneColorData(item.strokeColor) || { type: item.strokeColor.typename }) : '-');
            }
        } catch (eColor) {}
        return parts.join(',');
    }

    /**
     * Text that changes when the panel has to scan again: another document or selection, or a
     * selected object that was moved or recolored by hand. The panel asks for it all the time,
     * so only the first items of a large selection are looked at.
     */
    function getSelectionSignature() {
        try {
            if (noDocument()) return 'NONE';
            var doc = app.activeDocument;
            var sel = doc.selection;
            var len = sel ? sel.length : 0;
            var mode = (doc.documentColorSpace === DocumentColorSpace.RGB) ? 'RGB' : 'CMYK';
            var parts = [doc.name, mode, len];
            if (sel && sel.typename === 'TextRange') {
                parts.push('TextRange', sel.start);
            } else {
                for (var i = 0; i < len && i < MAX_SIGNATURE_ITEMS; i++) parts.push(describeItem(sel[i]));
                if (len > MAX_SIGNATURE_ITEMS) parts.push(describeItem(sel[len - 1]));
            }
            return parts.join('|');
        } catch (e) {
            return 'ERR';
        }
    }

    function findByName(collection, name) {
        for (var i = 0; i < collection.length; i++) {
            if (collection[i].name === name) return collection[i];
        }
        return null;
    }

    function savePaletteToSwatches() {
        try {
            if (noDocument() || _session.targets.length === 0) return toJSON({ ok: false, error: 'NO_TARGETS' });
            var doc = app.activeDocument;
            var group = null;
            var seen = {};
            var added = 0;

            for (var i = 0; i < _session.targets.length && added < MAX_SWATCHES; i++) {
                var data = null;
                try { data = cloneColorData(_session.targets[i].target[_session.targets[i].prop]); } catch (e) {}
                var name = '';
                if (data && data.type === 'CMYKColor') {
                    name = 'C' + Math.round(data.c) + '_M' + Math.round(data.m) + '_Y' + Math.round(data.y) + '_K' + Math.round(data.k);
                } else if (data && data.type === 'RGBColor') {
                    name = 'R' + Math.round(data.r) + '_G' + Math.round(data.g) + '_B' + Math.round(data.b);
                } else if (data && data.type === 'GrayColor') {
                    name = 'K' + Math.round(data.gray);
                }
                if (!name || seen[name]) continue;
                seen[name] = true;
                name = 'Tinta ' + name;
                if (findByName(doc.swatches, name)) continue; // saved before

                if (!group) group = findByName(doc.swatchGroups, 'Tinta Palette');
                if (!group) {
                    group = doc.swatchGroups.add();
                    group.name = 'Tinta Palette';
                }
                var swatch = doc.swatches.add();
                swatch.name = name;
                swatch.color = buildColorObject(data);
                group.addSwatch(swatch);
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
