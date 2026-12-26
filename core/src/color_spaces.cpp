#include "tinta/color_spaces.hpp"

#include <algorithm>
#include <cmath>

namespace tinta {

namespace {
constexpr float PI = 3.14159265358979323846f;
constexpr float DEG2RAD = PI / 180.0f;
constexpr float RAD2DEG = 180.0f / PI;

inline float labF(float t) {
    constexpr float delta = 6.0f / 29.0f;
    constexpr float d3 = delta * delta * delta;
    return (t > d3) ? std::cbrt(t) : (t / (3.0f * delta * delta) + 4.0f / 29.0f);
}

inline float labFInv(float t) {
    constexpr float delta = 6.0f / 29.0f;
    return (t > delta) ? (t * t * t) : (3.0f * delta * delta * (t - 4.0f / 29.0f));
}
} // namespace

float srgbToLinear(float c) {
    c = clampf(c, 0.0f, 1.0f);
    return (c <= 0.04045f) ? (c / 12.92f) : std::pow((c + 0.055f) / 1.055f, 2.4f);
}

float linearToSrgb(float c) {
    c = clampf(c, 0.0f, 1.0f);
    return (c <= 0.0031308f) ? (12.92f * c) : (1.055f * std::pow(c, 1.0f / 2.4f) - 0.055f);
}

RGB srgbToLinear(RGB c) {
    return {srgbToLinear(c.r), srgbToLinear(c.g), srgbToLinear(c.b)};
}

RGB linearToSrgb(RGB c) {
    return {linearToSrgb(c.r), linearToSrgb(c.g), linearToSrgb(c.b)};
}

Lab rgbToLab(RGB srgb) {
    RGB lin = srgbToLinear(srgb);
    // D65 reference white
    float x = (0.4124564f * lin.r + 0.3575761f * lin.g + 0.1804375f * lin.b) / 0.95047f;
    float y = (0.2126729f * lin.r + 0.7151522f * lin.g + 0.0721750f * lin.b) / 1.00000f;
    float z = (0.0193339f * lin.r + 0.1191920f * lin.g + 0.9503041f * lin.b) / 1.08883f;

    float fx = labF(x), fy = labF(y), fz = labF(z);
    return {116.0f * fy - 16.0f, 500.0f * (fx - fy), 200.0f * (fy - fz)};
}

RGB labToRgb(Lab lab) {
    float fy = (lab.l + 16.0f) / 116.0f;
    float fx = fy + lab.a / 500.0f;
    float fz = fy - lab.b / 200.0f;

    float x = labFInv(fx) * 0.95047f;
    float y = labFInv(fy) * 1.00000f;
    float z = labFInv(fz) * 1.08883f;

    RGB lin{
        3.2404542f * x - 1.5371385f * y - 0.4985314f * z,
       -0.9692660f * x + 1.8760108f * y + 0.0415560f * z,
        0.0556434f * x - 0.2040259f * y + 1.0572252f * z
    };
    return linearToSrgb(lin);
}

Oklab rgbToOklab(RGB srgb) {
    RGB lin = srgbToLinear(srgb);
    float l = std::cbrt(0.4122214708f * lin.r + 0.5363325363f * lin.g + 0.0514459929f * lin.b);
    float m = std::cbrt(0.2119034982f * lin.r + 0.6806995451f * lin.g + 0.1073969566f * lin.b);
    float s = std::cbrt(0.0883024619f * lin.r + 0.2817188376f * lin.g + 0.6299787005f * lin.b);
    return {
        0.2104542553f * l + 0.7936177850f * m - 0.0040720468f * s,
        1.9779984951f * l - 2.4285922050f * m + 0.4505937099f * s,
        0.0259040371f * l + 0.7827717662f * m - 0.8086757660f * s
    };
}

RGB oklabToRgb(Oklab ok) {
    float l_ = ok.l + 0.3963377774f * ok.a + 0.2158037573f * ok.b;
    float m_ = ok.l - 0.1055613458f * ok.a - 0.0638541728f * ok.b;
    float s_ = ok.l - 0.0894841775f * ok.a - 1.2914855480f * ok.b;

    float l = l_ * l_ * l_;
    float m = m_ * m_ * m_;
    float s = s_ * s_ * s_;

    RGB lin{
        +4.0767416621f * l - 3.3077115913f * m + 0.2309699292f * s,
        -1.2684380046f * l + 2.6097574011f * m - 0.3413193965f * s,
        -0.0041960863f * l - 0.7034186147f * m + 1.7076147010f * s
    };
    return linearToSrgb(lin);
}

Oklch oklabToOklch(Oklab ok) {
    float c = std::hypot(ok.a, ok.b);
    float h = std::fmod(std::atan2(ok.b, ok.a) * RAD2DEG + 360.0f, 360.0f);
    return {ok.l, c, h};
}

Oklab oklchToOklab(Oklch lch) {
    float rad = lch.h * DEG2RAD;
    return {lch.l, lch.c * std::cos(rad), lch.c * std::sin(rad)};
}

float deltaE2000(Lab lab1, Lab lab2) {
    float c1 = std::hypot(lab1.a, lab1.b);
    float c2 = std::hypot(lab2.a, lab2.b);
    float avgC = 0.5f * (c1 + c2);
    float avgC7 = std::pow(avgC, 7.0f);
    float g = 0.5f * (1.0f - std::sqrt(avgC7 / (avgC7 + 6103515625.0f))); // 25^7

    float a1p = (1.0f + g) * lab1.a;
    float a2p = (1.0f + g) * lab2.a;
    float c1p = std::hypot(a1p, lab1.b);
    float c2p = std::hypot(a2p, lab2.b);

    auto hpFn = [](float ap, float b) {
        if (std::fabs(ap) < 1e-6f && std::fabs(b) < 1e-6f) return 0.0f;
        float h = std::atan2(b, ap) * RAD2DEG;
        return h < 0.0f ? h + 360.0f : h;
    };
    float h1p = hpFn(a1p, lab1.b);
    float h2p = hpFn(a2p, lab2.b);

    float dLp = lab2.l - lab1.l;
    float dCp = c2p - c1p;
    float dhp = 0.0f;
    if (c1p * c2p > 1e-6f) {
        float diff = h2p - h1p;
        if (std::fabs(diff) <= 180.0f) dhp = diff;
        else if (diff > 180.0f) dhp = diff - 360.0f;
        else dhp = diff + 360.0f;
    }
    float dHp = 2.0f * std::sqrt(c1p * c2p) * std::sin(0.5f * dhp * DEG2RAD);

    float avgLp = 0.5f * (lab1.l + lab2.l);
    float avgCp = 0.5f * (c1p + c2p);
    float avgHp = h1p + h2p;
    if (c1p * c2p > 1e-6f) {
        if (std::fabs(h1p - h2p) <= 180.0f) avgHp = 0.5f * (h1p + h2p);
        else if (h1p + h2p < 360.0f) avgHp = 0.5f * (h1p + h2p + 360.0f);
        else avgHp = 0.5f * (h1p + h2p - 360.0f);
    }

    float t = 1.0f
        - 0.17f * std::cos((avgHp - 30.0f) * DEG2RAD)
        + 0.24f * std::cos((2.0f * avgHp) * DEG2RAD)
        + 0.32f * std::cos((3.0f * avgHp + 6.0f) * DEG2RAD)
        - 0.20f * std::cos((4.0f * avgHp - 63.0f) * DEG2RAD);

    float dTheta = 30.0f * std::exp(-std::pow((avgHp - 275.0f) / 25.0f, 2.0f));
    float avgCp7 = std::pow(avgCp, 7.0f);
    float rC = 2.0f * std::sqrt(avgCp7 / (avgCp7 + 6103515625.0f));
    float avgLm50 = avgLp - 50.0f;
    float sL = 1.0f + (0.015f * avgLm50 * avgLm50) / std::sqrt(20.0f + avgLm50 * avgLm50);
    float sC = 1.0f + 0.045f * avgCp;
    float sH = 1.0f + 0.015f * avgCp * t;
    float rT = -std::sin(2.0f * dTheta * DEG2RAD) * rC;

    float termL = dLp / sL;
    float termC = dCp / sC;
    float termH = dHp / sH;
    return std::sqrt(termL * termL + termC * termC + termH * termH + rT * termC * termH);
}

float relativeLuminance(RGB srgb) {
    RGB lin = srgbToLinear(srgb);
    return 0.2126f * lin.r + 0.7152f * lin.g + 0.0722f * lin.b;
}

float wcagContrastRatio(RGB a, RGB b) {
    float la = relativeLuminance(a);
    float lb = relativeLuminance(b);
    float hi = std::max(la, lb);
    float lo = std::min(la, lb);
    return (hi + 0.05f) / (lo + 0.05f);
}

void hueToRgbUnit(float hDeg, float out[3]) {
    float h = std::fmod(std::fmod(hDeg, 360.0f) + 360.0f, 360.0f) / 60.0f;
    float x = 1.0f - std::fabs(std::fmod(h, 2.0f) - 1.0f);
    if (h < 1.0f)      { out[0] = 1.0f; out[1] = x;    out[2] = 0.0f; }
    else if (h < 2.0f) { out[0] = x;    out[1] = 1.0f; out[2] = 0.0f; }
    else if (h < 3.0f) { out[0] = 0.0f; out[1] = 1.0f; out[2] = x;    }
    else if (h < 4.0f) { out[0] = 0.0f; out[1] = x;    out[2] = 1.0f; }
    else if (h < 5.0f) { out[0] = x;    out[1] = 0.0f; out[2] = 1.0f; }
    else               { out[0] = 1.0f; out[1] = 0.0f; out[2] = x;    }
}

CMYK rgbToCmyk(RGB srgb) {
    float r = clampf(srgb.r, 0.0f, 1.0f);
    float g = clampf(srgb.g, 0.0f, 1.0f);
    float b = clampf(srgb.b, 0.0f, 1.0f);
    float k = 1.0f - std::max(r, std::max(g, b));
    if (k >= 0.9999f) return {0.0f, 0.0f, 0.0f, 100.0f};
    float inv = 1.0f / (1.0f - k);
    return {
        (1.0f - r - k) * inv * 100.0f,
        (1.0f - g - k) * inv * 100.0f,
        (1.0f - b - k) * inv * 100.0f,
        k * 100.0f
    };
}

RGB cmykToRgb(CMYK cmyk) {
    float kInv = 1.0f - clampf(cmyk.k / 100.0f, 0.0f, 1.0f);
    return {
        (1.0f - clampf(cmyk.c / 100.0f, 0.0f, 1.0f)) * kInv,
        (1.0f - clampf(cmyk.m / 100.0f, 0.0f, 1.0f)) * kInv,
        (1.0f - clampf(cmyk.y / 100.0f, 0.0f, 1.0f)) * kInv
    };
}

CMYK enforceTIL(CMYK in, float til, float maxK) {
    if (til <= 0.0f || til >= 400.0f) return in;
    float c = clampf(in.c, 0.0f, 100.0f);
    float m = clampf(in.m, 0.0f, 100.0f);
    float y = clampf(in.y, 0.0f, 100.0f);
    float k = clampf(in.k, 0.0f, 100.0f);
    float kCap = maxK > 0.0f ? std::min(maxK, til) : std::min(100.0f, til);

    float total = c + m + y + k;
    if (total <= til) return {c, m, y, k};

    // Stage 1: Hue-invariant GCR neutral transfer (reduces total ink by 2*d)
    float excess = total - til;
    float gray = std::min(c, std::min(m, y));
    float kHead = std::max(0.0f, kCap - k);
    if (gray > 0.0f && kHead > 0.0f) {
        float d = std::min(gray, std::min(kHead, excess * 0.5f));
        c -= d; m -= d; y -= d; k += d;
        total = c + m + y + k;
    }

    // Stage 2: Preserve K, proportionally scale CMY
    if (total > til) {
        if (k > kCap) k = kCap;
        float cmy = c + m + y;
        float budget = std::max(0.0f, til - k);
        if (cmy > 1e-4f) {
            float sc = budget / cmy;
            if (sc < 1.0f) { c *= sc; m *= sc; y *= sc; }
        } else {
            k = std::min(k, til);
        }
    }
    return {c, m, y, k};
}

std::array<float, 9> buildHueRotationMatrix(float degrees) {
    float rad = degrees * DEG2RAD;
    float cosA = std::cos(rad);
    float sinA = std::sin(rad);
    float sq3 = 1.0f / std::sqrt(3.0f);
    float k1 = (1.0f - cosA) / 3.0f;
    return {
        cosA + k1, k1 - sq3 * sinA, k1 + sq3 * sinA,
        k1 + sq3 * sinA, cosA + k1, k1 - sq3 * sinA,
        k1 - sq3 * sinA, k1 + sq3 * sinA, cosA + k1
    };
}

} // namespace tinta
