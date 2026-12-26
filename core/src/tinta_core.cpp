#include "tinta_core.hpp"

#include <algorithm>
#include <cmath>

namespace tinta {

namespace {

constexpr float PI = 3.14159265358979323846f;

inline float clampf(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

inline uint8_t clampByte(float v) {
    if (v <= 0.0f) return 0;
    if (v >= 255.0f) return 255;
    return static_cast<uint8_t>(v + 0.5f);
}

inline float quantize5(float v) {
    return clampf(std::round(v * 20.0f) * 0.05f, 0.0f, 1.0f);
}

inline void hueToRgbUnit(float hDeg, float out[3]) {
    float h = std::fmod(std::fmod(hDeg, 360.0f) + 360.0f, 360.0f) / 60.0f;
    float x = 1.0f - std::fabs(std::fmod(h, 2.0f) - 1.0f);
    if (h < 1.0f)      { out[0] = 1.0f; out[1] = x;    out[2] = 0.0f; }
    else if (h < 2.0f) { out[0] = x;    out[1] = 1.0f; out[2] = 0.0f; }
    else if (h < 3.0f) { out[0] = 0.0f; out[1] = 1.0f; out[2] = x;    }
    else if (h < 4.0f) { out[0] = 0.0f; out[1] = x;    out[2] = 1.0f; }
    else if (h < 5.0f) { out[0] = x;    out[1] = 0.0f; out[2] = 1.0f; }
    else               { out[0] = 1.0f; out[1] = 0.0f; out[2] = x;    }
}

inline void wheelVec(float wx, float wy, float out[3]) {
    float rad = std::min(1.0f, std::hypot(wx, wy));
    if (rad < 0.01f) { out[0] = out[1] = out[2] = 0.0f; return; }
    float deg = std::fmod(std::atan2(-wy, wx) * 180.0f / PI + 360.0f, 360.0f);
    float rgb[3];
    hueToRgbUnit(deg, rgb);
    float avg = (rgb[0] + rgb[1] + rgb[2]) / 3.0f;
    out[0] = (rgb[0] - avg) * rad;
    out[1] = (rgb[1] - avg) * rad;
    out[2] = (rgb[2] - avg) * rad;
}

} // namespace

std::array<float, LUT_SIZE> buildLUT(const std::vector<Point2D>& rawPoints, bool linear, bool step5) {
    std::array<float, LUT_SIZE> lut{};
    std::vector<Point2D> pts = rawPoints;
    if (pts.empty()) {
        pts = {{0.0f, 0.0f}, {1.0f, 1.0f}};
    } else if (pts.size() == 1) {
        pts = {{0.0f, clampf(pts[0].y, 0.0f, 1.0f)}, {1.0f, clampf(pts[0].y, 0.0f, 1.0f)}};
    }

    for (auto& p : pts) {
        p.x = clampf(p.x, 0.0f, 1.0f);
        p.y = clampf(p.y, 0.0f, 1.0f);
    }
    std::sort(pts.begin(), pts.end(), [](const Point2D& a, const Point2D& b) { return a.x < b.x; });

    std::vector<Point2D> dedup;
    dedup.push_back(pts[0]);
    for (size_t i = 1; i < pts.size(); ++i) {
        if (pts[i].x - dedup.back().x < 1e-4f) dedup.back().y = pts[i].y;
        else dedup.push_back(pts[i]);
    }

    const size_t n = dedup.size();
    const bool smooth = !linear && n >= 3;
    std::vector<float> tangents(n, 0.0f);

    if (smooth) {
        std::vector<float> dx(n - 1), m(n - 1);
        for (size_t i = 0; i < n - 1; ++i) {
            dx[i] = dedup[i + 1].x - dedup[i].x;
            m[i] = dx[i] > 0.0f ? (dedup[i + 1].y - dedup[i].y) / dx[i] : 0.0f;
        }
        tangents[0] = m[0];
        tangents[n - 1] = m[n - 2];
        for (size_t j = 1; j < n - 1; ++j) {
            if (m[j - 1] * m[j] <= 0.0f) {
                tangents[j] = 0.0f;
            } else {
                float w1 = 2.0f * dx[j] + dx[j - 1];
                float w2 = dx[j] + 2.0f * dx[j - 1];
                tangents[j] = (w1 + w2) / (w1 / m[j - 1] + w2 / m[j]);
            }
        }
        // Fritsch-Carlson overshoot guard
        for (size_t k = 0; k < n - 1; ++k) {
            if (std::fabs(m[k]) < 1e-6f) {
                tangents[k] = tangents[k + 1] = 0.0f;
            } else {
                float alpha = tangents[k] / m[k];
                float beta = tangents[k + 1] / m[k];
                float hyp = alpha * alpha + beta * beta;
                if (hyp > 9.0f) {
                    float tau = 3.0f / std::sqrt(hyp);
                    tangents[k] = tau * alpha * m[k];
                    tangents[k + 1] = tau * beta * m[k];
                }
            }
        }
    }

    for (int i = 0; i < LUT_SIZE; ++i) {
        float x = static_cast<float>(i) / static_cast<float>(LUT_SIZE - 1);
        float y = 0.0f;
        if (x <= dedup.front().x) {
            y = dedup.front().y;
        } else if (x >= dedup.back().x) {
            y = dedup.back().y;
        } else {
            size_t lo = 0, hi = n - 1;
            while (hi - lo > 1) {
                size_t mid = (lo + hi) >> 1;
                if (dedup[mid].x <= x) lo = mid;
                else hi = mid;
            }
            float h = dedup[lo + 1].x - dedup[lo].x;
            float t = h > 1e-6f ? (x - dedup[lo].x) / h : 0.0f;
            if (!smooth) {
                y = dedup[lo].y + t * (dedup[lo + 1].y - dedup[lo].y);
            } else {
                float t2 = t * t, t3 = t2 * t;
                y = (2.0f * t3 - 3.0f * t2 + 1.0f) * dedup[lo].y
                  + (t3 - 2.0f * t2 + t) * h * tangents[lo]
                  + (-2.0f * t3 + 3.0f * t2) * dedup[lo + 1].y
                  + (t3 - t2) * h * tangents[lo + 1];
            }
        }
        y = clampf(y, 0.0f, 1.0f);
        lut[i] = step5 ? quantize5(y) : y;
    }
    return lut;
}

std::array<float, LUT_SIZE> composeLUTs(const std::array<float, LUT_SIZE>& ch,
                                        const std::array<float, LUT_SIZE>& master,
                                        bool step5) {
    std::array<float, LUT_SIZE> out{};
    for (int i = 0; i < LUT_SIZE; ++i) {
        float scaled = clampf(ch[i], 0.0f, 1.0f) * static_cast<float>(LUT_SIZE - 1);
        int i0 = static_cast<int>(scaled);
        int i1 = std::min(LUT_SIZE - 1, i0 + 1);
        float frac = scaled - static_cast<float>(i0);
        float val = master[i0] * (1.0f - frac) + master[i1] * frac;
        out[i] = step5 ? quantize5(val) : clampf(val, 0.0f, 1.0f);
    }
    return out;
}

std::array<float, LUT_SIZE> applyToneModifiers(const std::array<float, LUT_SIZE>& lut,
                                               const LevelsParams& mods,
                                               bool isCMYK) {
    float bIn = clampf(mods.blackIn / 100.0f, 0.0f, 0.9f);
    float wIn = clampf(1.0f - mods.whiteIn / 100.0f, bIn + 0.05f, 1.0f);
    float gamma = clampf(mods.gamma, 0.2f, 3.0f);
    float sh = clampf(mods.shadows / 100.0f, -1.0f, 1.0f);
    float hi = clampf(mods.highlights / 100.0f, -1.0f, 1.0f);

    bool hasLevels = bIn > 1e-4f || wIn < 1.0f - 1e-4f || std::fabs(gamma - 1.0f) > 1e-4f;
    bool hasSH = std::fabs(sh) > 1e-4f || std::fabs(hi) > 1e-4f;
    if (!hasLevels && !hasSH) return lut;

    std::array<float, LUT_SIZE> out{};
    float invGamma = 1.0f / gamma;
    float invSpan = 1.0f / (wIn - bIn);
    for (int i = 0; i < LUT_SIZE; ++i) {
        float lum = isCMYK ? (1.0f - lut[i]) : lut[i];
        if (hasLevels) {
            lum = clampf((lum - bIn) * invSpan, 0.0f, 1.0f);
            lum = std::pow(lum, invGamma);
        }
        if (hasSH) {
            float shW = (1.0f - lum) * (1.0f - lum) * lum * 4.0f;
            float hiW = lum * lum * (1.0f - lum) * 4.0f;
            lum = clampf(lum + sh * 0.32f * shW + hi * 0.32f * hiW, 0.0f, 1.0f);
        }
        out[i] = isCMYK ? (1.0f - lum) : lum;
    }
    return out;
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

    // Stage 1: Hue-invariant neutral transfer (CMY -> K saves 2*d total ink)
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

void gradeRGBA(const uint8_t* src, uint8_t* dst, int width, int height, const GradeParams& p) {
    uint8_t masterU8[LUT_SIZE];
    uint8_t lutR[LUT_SIZE], lutG[LUT_SIZE], lutB[LUT_SIZE];
    for (int i = 0; i < LUT_SIZE; ++i) {
        masterU8[i] = clampByte(p.lutMaster[i] * 255.0f);
        lutR[i] = clampByte(p.lut0[i] * 255.0f);
        lutG[i] = clampByte(p.lut1[i] * 255.0f);
        lutB[i] = clampByte(p.lut2[i] * 255.0f);
    }

    const float temp = p.temp / 100.0f;
    const float tint = p.tint / 100.0f;
    const float vib = p.vibrance / 100.0f;
    const float sat = p.saturation / 100.0f;
    const bool hasTempTint = std::fabs(temp) > 1e-4f || std::fabs(tint) > 1e-4f;
    const bool hasVibSat = std::fabs(vib) > 1e-4f || std::fabs(sat) > 1e-4f;
    const float tilNorm = (p.autoClampTil && p.til > 0.0f && p.til < 400.0f) ? p.til / 100.0f : 0.0f;

    // Hue rotation matrix
    const bool hasHue = std::fabs(p.hueShift) > 0.5f;
    float h00 = 1, h01 = 0, h02 = 0, h10 = 0, h11 = 1, h12 = 0, h20 = 0, h21 = 0, h22 = 1;
    if (hasHue) {
        float rad = p.hueShift * PI / 180.0f;
        float cosA = std::cos(rad), sinA = std::sin(rad), sq3 = 1.0f / std::sqrt(3.0f);
        float k1 = (1.0f - cosA) / 3.0f;
        h00 = cosA + k1; h01 = k1 - sq3 * sinA; h02 = k1 + sq3 * sinA;
        h10 = k1 + sq3 * sinA; h11 = cosA + k1; h12 = k1 - sq3 * sinA;
        h20 = k1 - sq3 * sinA; h21 = k1 + sq3 * sinA; h22 = cosA + k1;
    }

    // 3-Way Color Wheels
    float wL[3], wG[3], wH[3];
    wheelVec(p.wheels.liftX, p.wheels.liftY, wL);
    wheelVec(p.wheels.gammaX, p.wheels.gammaY, wG);
    wheelVec(p.wheels.gainX, p.wheels.gainY, wH);
    const bool hasWheels = (std::fabs(wL[0]) + std::fabs(wL[1]) + std::fabs(wG[0]) + std::fabs(wG[1]) + std::fabs(wH[0]) + std::fabs(wH[1])) > 1e-3f;

    const bool hasSel = p.selective.active;
    const bool hasGm = p.gradientMap.enabled && p.gradientMap.mix > 0.0f;
    const float gmMix = clampf(p.gradientMap.mix / 100.0f, 0.0f, 1.0f);
    const float grainAmt = p.grain.amount > 0.0f ? (p.grain.amount / 100.0f) * 52.0f : 0.0f;
    const int grainSize = p.grain.size >= 3 ? 3 : (p.grain.size >= 2 ? 2 : 1);
    const float halAmt = p.grain.halation > 0.0f ? p.grain.halation / 100.0f : 0.0f;
    const float vigAmt = p.grain.vignette / 100.0f;
    const bool hasVig = std::fabs(vigAmt) > 1e-4f;

    const float cx = width * 0.5f;
    const float cy = height * 0.5f;
    const float invMaxDist2 = 1.0f / std::max(1.0f, cx * cx + cy * cy);

    const size_t totalPx = static_cast<size_t>(width) * static_cast<size_t>(height);

    for (size_t idx = 0; idx < totalPx; ++idx) {
        const size_t off = idx * 4;
        const uint8_t a = src[off + 3];
        dst[off + 3] = a;
        if (a == 0) {
            dst[off] = src[off]; dst[off + 1] = src[off + 1]; dst[off + 2] = src[off + 2];
            continue;
        }

        float r = src[off], g = src[off + 1], b = src[off + 2];

        // 1. Tone Curves
        if (p.luminosityOnly) {
            float y0 = 0.2126f * r + 0.7152f * g + 0.0722f * b;
            float y1 = p.isCMYK ? (255.0f - masterU8[clampByte(255.0f - y0)]) : static_cast<float>(masterU8[clampByte(y0)]);
            float d = y1 - y0;
            r += d; g += d; b += d;
            float mn = std::min(r, std::min(g, b));
            float mx = std::max(r, std::max(g, b));
            if (mn < 0.0f && y1 > mn) {
                float sc = y1 / (y1 - mn);
                r = y1 + (r - y1) * sc; g = y1 + (g - y1) * sc; b = y1 + (b - y1) * sc;
            }
            if (mx > 255.0f && mx > y1) {
                float sc = (255.0f - y1) / (mx - y1);
                r = y1 + (r - y1) * sc; g = y1 + (g - y1) * sc; b = y1 + (b - y1) * sc;
            }
        } else if (!p.isCMYK) {
            r = lutR[src[off]];
            g = lutG[src[off + 1]];
            b = lutB[src[off + 2]];
        } else {
            float rn = r / 255.0f, gn = g / 255.0f, bn = b / 255.0f;
            float kIn = 1.0f - std::max(rn, std::max(gn, bn));
            float inv = kIn < 0.999f ? 1.0f / (1.0f - kIn) : 0.0f;
            float cOut = p.lut0[clampByte((1.0f - rn - kIn) * inv * 255.0f)];
            float mOut = p.lut1[clampByte((1.0f - gn - kIn) * inv * 255.0f)];
            float yOut = p.lut2[clampByte((1.0f - bn - kIn) * inv * 255.0f)];
            float kOut = p.lut3[clampByte(kIn * 255.0f)];
            if (tilNorm > 0.0f && (cOut + mOut + yOut + kOut) > tilNorm) {
                float cmyS = cOut + mOut + yOut;
                float bud = std::max(0.0f, tilNorm - kOut);
                if (cmyS > 1e-4f) {
                    float sc = bud / cmyS;
                    cOut *= sc; mOut *= sc; yOut *= sc;
                }
            }
            float kInv = 1.0f - kOut;
            r = 255.0f * (1.0f - cOut) * kInv;
            g = 255.0f * (1.0f - mOut) * kInv;
            b = 255.0f * (1.0f - yOut) * kInv;
        }

        // 2. Temp & Tint
        if (hasTempTint) {
            float yl = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
            float w = 1.0f - (2.0f * yl - 1.0f) * (2.0f * yl - 1.0f);
            r += (temp * 36.0f + tint * 14.0f) * w;
            g += (-tint * 28.0f) * w;
            b += (-temp * 36.0f + tint * 14.0f) * w;
        }

        // 3. Vibrance & Saturation
        if (hasVibSat) {
            float luma = 0.2126f * r + 0.7152f * g + 0.0722f * b;
            float mx = std::max(r, std::max(g, b));
            float mn = std::min(r, std::min(g, b));
            float curSat = mx > 0.0f ? (mx - mn) / mx : 0.0f;
            float skin = (r > g && g > b) ? 0.65f : 1.0f;
            float fac = 1.0f + sat + vib * (1.0f - curSat) * skin;
            r = luma + (r - luma) * fac;
            g = luma + (g - luma) * fac;
            b = luma + (b - luma) * fac;
        }

        // 4. Hue Shift
        if (hasHue) {
            float hr = h00 * r + h01 * g + h02 * b;
            float hg = h10 * r + h11 * g + h12 * b;
            float hb = h20 * r + h21 * g + h22 * b;
            r = hr; g = hg; b = hb;
        }

        // 5. True B&W
        if (p.bwEnabled) {
            float gr = 0.299f * r + 0.587f * g + 0.114f * b;
            r = g = b = gr;
        }

        // 6. 3-Way Wheels
        if (hasWheels) {
            float lw = clampf((0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f, 0.0f, 1.0f);
            float mL = (1.0f - lw) * (1.0f - lw) * 85.0f;
            float mG = 4.0f * lw * (1.0f - lw) * 75.0f;
            float mH = lw * lw * 85.0f;
            r += wL[0] * mL + wG[0] * mG + wH[0] * mH;
            g += wL[1] * mL + wG[1] * mG + wH[1] * mH;
            b += wL[2] * mL + wG[2] * mG + wH[2] * mH;
        }

        // 7. Selective Color (9 ranges)
        if (hasSel) {
            float sr = r / 255.0f, sg = g / 255.0f, sb = b / 255.0f;
            float mxS = std::max(sr, std::max(sg, sb));
            float mnS = std::min(sr, std::min(sg, sb));
            float dC = 0, dM = 0, dY = 0, dK = 0;
            auto acc = [&](float w, const SelectiveDelta& sd) {
                if (w > 0.0f) { dC += sd.c * w; dM += sd.m * w; dY += sd.y * w; dK += sd.k * w; }
            };
            acc(sr - std::max(sg, sb), p.selective.reds);
            acc(std::min(sr, sg) - sb, p.selective.yellows);
            acc(sg - std::max(sr, sb), p.selective.greens);
            acc(std::min(sg, sb) - sr, p.selective.cyans);
            acc(sb - std::max(sr, sg), p.selective.blues);
            acc(std::min(sr, sb) - sg, p.selective.magentas);
            acc(mnS, p.selective.whites);
            acc(1.0f - mxS, p.selective.blacks);
            acc(1.0f - (std::fabs(mxS - 0.5f) + std::fabs(mnS - 0.5f)), p.selective.neutrals);
            r -= (dC + dK) * 2.55f;
            g -= (dM + dK) * 2.55f;
            b -= (dY + dK) * 2.55f;
        }

        // 8. Gradient Map
        if (hasGm) {
            float lGm = clampf((0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f, 0.0f, 1.0f);
            if (p.gradientMap.reverse) lGm = 1.0f - lGm;
            float mr, mg, mb;
            if (lGm < 0.5f) {
                float t = lGm * 2.0f;
                mr = p.gradientMap.c0[0] + (p.gradientMap.c1[0] - p.gradientMap.c0[0]) * t;
                mg = p.gradientMap.c0[1] + (p.gradientMap.c1[1] - p.gradientMap.c0[1]) * t;
                mb = p.gradientMap.c0[2] + (p.gradientMap.c1[2] - p.gradientMap.c0[2]) * t;
            } else {
                float t = (lGm - 0.5f) * 2.0f;
                mr = p.gradientMap.c1[0] + (p.gradientMap.c2[0] - p.gradientMap.c1[0]) * t;
                mg = p.gradientMap.c1[1] + (p.gradientMap.c2[1] - p.gradientMap.c1[1]) * t;
                mb = p.gradientMap.c1[2] + (p.gradientMap.c2[2] - p.gradientMap.c1[2]) * t;
            }
            r = r * (1.0f - gmMix) + mr * gmMix;
            g = g * (1.0f - gmMix) + mg * gmMix;
            b = b * (1.0f - gmMix) + mb * gmMix;
        }

        // 9. Halation & CMYK Soft-Proof
        if (halAmt > 0.0f) {
            float lh = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
            if (lh > 0.68f) {
                float hs = ((lh - 0.68f) / 0.32f) * halAmt;
                r += hs * 48.0f; g += hs * 14.0f; b -= hs * 18.0f;
            }
        }
        if (p.softProofCmyk) {
            float lSp = 0.2126f * r + 0.7152f * g + 0.0722f * b;
            r = 12.0f + (lSp + (r - lSp) * 0.86f) * 0.93f;
            g = 12.0f + (lSp + (g - lSp) * 0.82f) * 0.93f;
            b = 14.0f + (lSp + (b - lSp) * 0.78f) * 0.91f;
        }

        // 10. Optical Vignette & Analog Film Grain
        if (hasVig || grainAmt > 0.0f) {
            int px = static_cast<int>(idx % static_cast<size_t>(width));
            int py = static_cast<int>(idx / static_cast<size_t>(width));
            if (hasVig) {
                float dx = static_cast<float>(px) - cx;
                float dy = static_cast<float>(py) - cy;
                float dist = (dx * dx + dy * dy) * invMaxDist2;
                float vf = 1.0f + vigAmt * 0.65f * dist * dist;
                r *= vf; g *= vf; b *= vf;
            }
            if (grainAmt > 0.0f) {
                uint32_t gx = static_cast<uint32_t>(px / grainSize);
                uint32_t gy = static_cast<uint32_t>(py / grainSize);
                uint32_t seed = (gx * 374761393u + gy * 668265263u) ^ 0x5bf03635u;
                seed = (seed ^ (seed >> 13)) * 1274126177u;
                float n1 = static_cast<float>(seed ^ (seed >> 16)) / 2147483648.0f - 1.0f;
                float lg = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
                float gMask = 0.35f + 0.65f * (1.0f - (2.0f * lg - 1.0f) * (2.0f * lg - 1.0f));
                float amp = grainAmt * gMask;
                if (p.grain.mono) {
                    float gnVal = n1 * amp;
                    r += gnVal; g += gnVal; b += gnVal;
                } else {
                    uint32_t s2 = (seed ^ 0x27d4eb2du) * 1597334677u;
                    float n2 = static_cast<float>(s2 ^ (s2 >> 15)) / 2147483648.0f - 1.0f;
                    uint32_t s3 = (s2 ^ 0x165667b1u) * 2246822519u;
                    float n3 = static_cast<float>(s3 ^ (s3 >> 16)) / 2147483648.0f - 1.0f;
                    r += n1 * amp; g += n2 * amp; b += n3 * amp;
                }
            }
        }

        dst[off]     = clampByte(r);
        dst[off + 1] = clampByte(g);
        dst[off + 2] = clampByte(b);
    }
}

Histogram64 extractHistogramRGBA(const uint8_t* src, int width, int height) {
    Histogram64 h{};
    const size_t totalPx = static_cast<size_t>(width) * static_cast<size_t>(height);
    const size_t step = totalPx > 400000 ? 2 : 1;

    for (size_t idx = 0; idx < totalPx; idx += step) {
        const size_t off = idx * 4;
        if (src[off + 3] == 0) continue;
        uint8_t r = src[off], g = src[off + 1], b = src[off + 2];
        h.r[r >> 2]++;
        h.g[g >> 2]++;
        h.b[b >> 2]++;
        uint8_t lum = clampByte(0.2126f * r + 0.7152f * g + 0.0722f * b);
        h.master[lum >> 2]++;

        float rn = r / 255.0f, gn = g / 255.0f, bn = b / 255.0f;
        float k = 1.0f - std::max(rn, std::max(gn, bn));
        float inv = k < 0.999f ? 1.0f / (1.0f - k) : 0.0f;
        int ci = std::min(63, static_cast<int>((1.0f - rn - k) * inv * 63.0f + 0.5f));
        int mi = std::min(63, static_cast<int>((1.0f - gn - k) * inv * 63.0f + 0.5f));
        int yi = std::min(63, static_cast<int>((1.0f - bn - k) * inv * 63.0f + 0.5f));
        int ki = std::min(63, static_cast<int>(k * 63.0f + 0.5f));
        h.c[ci]++; h.m[mi]++; h.y[yi]++; h.k[ki]++;
    }
    return h;
}

} // namespace tinta
