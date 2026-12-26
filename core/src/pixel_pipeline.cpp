#include "tinta/pixel_pipeline.hpp"

#include <algorithm>
#include <cmath>
#include <thread>
#include <vector>

namespace tinta {

namespace {
constexpr float PI = 3.14159265358979323846f;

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

struct PreparedContext {
    uint8_t masterU8[LUT_SIZE]{};
    uint8_t lutR[LUT_SIZE]{}, lutG[LUT_SIZE]{}, lutB[LUT_SIZE]{};
    float temp, tint, vib, sat, tilNorm;
    bool hasTempTint, hasVibSat, hasHue, hasWheels, hasSel, hasGm, hasVig;
    std::array<float, 9> hueMat{};
    float wL[3]{}, wG[3]{}, wH[3]{};
    float gmMix, grainAmt, halAmt, vigAmt;
    int grainSize;
    float cx, cy, invMaxDist2;
};

PreparedContext prepareContext(int width, int height, const GradeParams& p) {
    PreparedContext ctx{};
    for (int i = 0; i < LUT_SIZE; ++i) {
        ctx.masterU8[i] = clampByte(p.lutMaster[i] * 255.0f);
        ctx.lutR[i] = clampByte(p.lut0[i] * 255.0f);
        ctx.lutG[i] = clampByte(p.lut1[i] * 255.0f);
        ctx.lutB[i] = clampByte(p.lut2[i] * 255.0f);
    }
    ctx.temp = p.temp / 100.0f;
    ctx.tint = p.tint / 100.0f;
    ctx.vib = p.vibrance / 100.0f;
    ctx.sat = p.saturation / 100.0f;
    ctx.hasTempTint = std::fabs(ctx.temp) > 1e-4f || std::fabs(ctx.tint) > 1e-4f;
    ctx.hasVibSat = std::fabs(ctx.vib) > 1e-4f || std::fabs(ctx.sat) > 1e-4f;
    ctx.tilNorm = (p.autoClampTil && p.til > 0.0f && p.til < 400.0f) ? p.til / 100.0f : 0.0f;
    ctx.hasHue = std::fabs(p.hueShift) > 0.5f;
    if (ctx.hasHue) ctx.hueMat = buildHueRotationMatrix(p.hueShift);

    wheelVec(p.wheels.liftX, p.wheels.liftY, ctx.wL);
    wheelVec(p.wheels.gammaX, p.wheels.gammaY, ctx.wG);
    wheelVec(p.wheels.gainX, p.wheels.gainY, ctx.wH);
    ctx.hasWheels = (std::fabs(ctx.wL[0]) + std::fabs(ctx.wL[1]) + std::fabs(ctx.wG[0]) + std::fabs(ctx.wG[1]) + std::fabs(ctx.wH[0]) + std::fabs(ctx.wH[1])) > 1e-3f;

    ctx.hasSel = p.selective.active;
    ctx.hasGm = p.gradientMap.enabled && p.gradientMap.mix > 0.0f;
    ctx.gmMix = clampf(p.gradientMap.mix / 100.0f, 0.0f, 1.0f);
    ctx.grainAmt = p.grain.amount > 0.0f ? (p.grain.amount / 100.0f) * 52.0f : 0.0f;
    ctx.grainSize = p.grain.size >= 3 ? 3 : (p.grain.size >= 2 ? 2 : 1);
    ctx.halAmt = p.grain.halation > 0.0f ? p.grain.halation / 100.0f : 0.0f;
    ctx.vigAmt = p.grain.vignette / 100.0f;
    ctx.hasVig = std::fabs(ctx.vigAmt) > 1e-4f;
    ctx.cx = width * 0.5f;
    ctx.cy = height * 0.5f;
    ctx.invMaxDist2 = 1.0f / std::max(1.0f, ctx.cx * ctx.cx + ctx.cy * ctx.cy);
    return ctx;
}

void gradeRows(const uint8_t* src, uint8_t* dst, int width, int yStart, int yEnd,
               const GradeParams& p, const PreparedContext& ctx) {
    for (int py = yStart; py < yEnd; ++py) {
        const size_t rowBase = static_cast<size_t>(py) * static_cast<size_t>(width) * 4;
        for (int px = 0; px < width; ++px) {
            const size_t off = rowBase + static_cast<size_t>(px) * 4;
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
                float y1 = p.isCMYK ? (255.0f - ctx.masterU8[clampByte(255.0f - y0)]) : static_cast<float>(ctx.masterU8[clampByte(y0)]);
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
                r = ctx.lutR[src[off]];
                g = ctx.lutG[src[off + 1]];
                b = ctx.lutB[src[off + 2]];
            } else {
                float rn = r / 255.0f, gn = g / 255.0f, bn = b / 255.0f;
                float kIn = 1.0f - std::max(rn, std::max(gn, bn));
                float inv = kIn < 0.999f ? 1.0f / (1.0f - kIn) : 0.0f;
                float cOut = p.lut0[clampByte((1.0f - rn - kIn) * inv * 255.0f)];
                float mOut = p.lut1[clampByte((1.0f - gn - kIn) * inv * 255.0f)];
                float yOut = p.lut2[clampByte((1.0f - bn - kIn) * inv * 255.0f)];
                float kOut = p.lut3[clampByte(kIn * 255.0f)];
                if (ctx.tilNorm > 0.0f && (cOut + mOut + yOut + kOut) > ctx.tilNorm) {
                    float cmyS = cOut + mOut + yOut;
                    float bud = std::max(0.0f, ctx.tilNorm - kOut);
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
            if (ctx.hasTempTint) {
                float yl = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
                float w = 1.0f - (2.0f * yl - 1.0f) * (2.0f * yl - 1.0f);
                r += (ctx.temp * 36.0f + ctx.tint * 14.0f) * w;
                g += (-ctx.tint * 28.0f) * w;
                b += (-ctx.temp * 36.0f + ctx.tint * 14.0f) * w;
            }

            // 3. Vibrance & Saturation
            if (ctx.hasVibSat) {
                float luma = 0.2126f * r + 0.7152f * g + 0.0722f * b;
                float mx = std::max(r, std::max(g, b));
                float mn = std::min(r, std::min(g, b));
                float curSat = mx > 0.0f ? (mx - mn) / mx : 0.0f;
                float skin = (r > g && g > b) ? 0.65f : 1.0f;
                float fac = 1.0f + ctx.sat + ctx.vib * (1.0f - curSat) * skin;
                r = luma + (r - luma) * fac;
                g = luma + (g - luma) * fac;
                b = luma + (b - luma) * fac;
            }

            // 4. Hue Shift
            if (ctx.hasHue) {
                const auto& m = ctx.hueMat;
                float hr = m[0] * r + m[1] * g + m[2] * b;
                float hg = m[3] * r + m[4] * g + m[5] * b;
                float hb = m[6] * r + m[7] * g + m[8] * b;
                r = hr; g = hg; b = hb;
            }

            // 5. True B&W
            if (p.bwEnabled) {
                float gr = 0.299f * r + 0.587f * g + 0.114f * b;
                r = g = b = gr;
            }

            // 6. 3-Way Wheels
            if (ctx.hasWheels) {
                float lw = clampf((0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f, 0.0f, 1.0f);
                float mL = (1.0f - lw) * (1.0f - lw) * 85.0f;
                float mG = 4.0f * lw * (1.0f - lw) * 75.0f;
                float mH = lw * lw * 85.0f;
                r += ctx.wL[0] * mL + ctx.wG[0] * mG + ctx.wH[0] * mH;
                g += ctx.wL[1] * mL + ctx.wG[1] * mG + ctx.wH[1] * mH;
                b += ctx.wL[2] * mL + ctx.wG[2] * mG + ctx.wH[2] * mH;
            }

            // 7. Selective Color (9 ranges)
            if (ctx.hasSel) {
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
            if (ctx.hasGm) {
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
                r = r * (1.0f - ctx.gmMix) + mr * ctx.gmMix;
                g = g * (1.0f - ctx.gmMix) + mg * ctx.gmMix;
                b = b * (1.0f - ctx.gmMix) + mb * ctx.gmMix;
            }

            // 9. Halation & CMYK Soft-Proof
            if (ctx.halAmt > 0.0f) {
                float lh = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
                if (lh > 0.68f) {
                    float hs = ((lh - 0.68f) / 0.32f) * ctx.halAmt;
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
            if (ctx.hasVig) {
                float dx = static_cast<float>(px) - ctx.cx;
                float dy = static_cast<float>(py) - ctx.cy;
                float dist = (dx * dx + dy * dy) * ctx.invMaxDist2;
                float vf = 1.0f + ctx.vigAmt * 0.65f * dist * dist;
                r *= vf; g *= vf; b *= vf;
            }
            if (ctx.grainAmt > 0.0f) {
                uint32_t gx = static_cast<uint32_t>(px / ctx.grainSize);
                uint32_t gy = static_cast<uint32_t>(py / ctx.grainSize);
                uint32_t seed = (gx * 374761393u + gy * 668265263u) ^ 0x5bf03635u;
                seed = (seed ^ (seed >> 13)) * 1274126177u;
                float n1 = static_cast<float>(seed ^ (seed >> 16)) / 2147483648.0f - 1.0f;
                float lg = (0.2126f * r + 0.7152f * g + 0.0722f * b) / 255.0f;
                float gMask = 0.35f + 0.65f * (1.0f - (2.0f * lg - 1.0f) * (2.0f * lg - 1.0f));
                float amp = ctx.grainAmt * gMask;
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

            dst[off]     = clampByte(r);
            dst[off + 1] = clampByte(g);
            dst[off + 2] = clampByte(b);
        }
    }
}
} // namespace

void gradeRGBA(const uint8_t* src, uint8_t* dst, int width, int height, const GradeParams& params) {
    if (!src || !dst || width <= 0 || height <= 0) return;
    PreparedContext ctx = prepareContext(width, height, params);

    const size_t totalPx = static_cast<size_t>(width) * static_cast<size_t>(height);
    unsigned int hw = std::thread::hardware_concurrency();
    int numThreads = (totalPx >= 65536 && hw > 1) ? static_cast<int>(std::min(hw, 8u)) : 1;

    if (numThreads <= 1 || height < numThreads * 4) {
        gradeRows(src, dst, width, 0, height, params, ctx);
        return;
    }

    std::vector<std::thread> workers;
    workers.reserve(static_cast<size_t>(numThreads - 1));
    int rowsPerThread = height / numThreads;

    for (int t = 0; t < numThreads - 1; ++t) {
        int y0 = t * rowsPerThread;
        int y1 = (t + 1) * rowsPerThread;
        workers.emplace_back(gradeRows, src, dst, width, y0, y1, std::cref(params), std::cref(ctx));
    }
    gradeRows(src, dst, width, (numThreads - 1) * rowsPerThread, height, params, ctx);
    for (auto& w : workers) w.join();
}

Histogram64 extractHistogramRGBA(const uint8_t* src, int width, int height) {
    Histogram64 h{};
    if (!src || width <= 0 || height <= 0) return h;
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

        CMYK cmyk = rgbToCmyk({r / 255.0f, g / 255.0f, b / 255.0f});
        h.c[std::min(63, static_cast<int>(cmyk.c * 0.63f + 0.5f))]++;
        h.m[std::min(63, static_cast<int>(cmyk.m * 0.63f + 0.5f))]++;
        h.y[std::min(63, static_cast<int>(cmyk.y * 0.63f + 0.5f))]++;
        h.k[std::min(63, static_cast<int>(cmyk.k * 0.63f + 0.5f))]++;
    }
    return h;
}

} // namespace tinta
