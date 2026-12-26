#include "tinta/pixel_pipeline.hpp"
#include "tinta/parallel.hpp"

#include <algorithm>
#include <cmath>
#include <vector>

namespace tinta {

namespace {
constexpr float PI = 3.14159265358979323846f;
constexpr int MIN_PIXELS_PER_THREAD = 16384;

inline float luma(float r, float g, float b) {
    return 0.2126f * r + 0.7152f * g + 0.0722f * b;
}

std::array<float, 3> wheelVector(float x, float y) {
    const float radius = std::min(1.0f, std::hypot(x, y));
    if (radius < 0.01f) return {0.0f, 0.0f, 0.0f};
    float rgb[3];
    hueToRgbUnit(std::fmod(std::atan2(-y, x) * 180.0f / PI + 360.0f, 360.0f), rgb);
    const float avg = (rgb[0] + rgb[1] + rgb[2]) / 3.0f;
    return {(rgb[0] - avg) * radius, (rgb[1] - avg) * radius, (rgb[2] - avg) * radius};
}

// Everything that is the same for every pixel, worked out once per image
struct Context {
    std::array<uint8_t, LUT_SIZE> master{}, lutR{}, lutG{}, lutB{};
    float til = 0.0f; // percent, 0 when off
    float temp = 0.0f, tint = 0.0f, vibrance = 0.0f, saturation = 0.0f;
    bool hasTempTint = false, hasVibSat = false, hasHue = false, hasSplit = false;
    bool hasWheels = false, hasGradientMap = false, hasVignette = false;
    std::array<float, 9> hue{};
    float bwR = 0.0f, bwG = 0.0f, bwB = 0.0f;
    std::array<float, 3> shadowRgb{}, highlightRgb{};
    float shadowAmount = 0.0f, highlightAmount = 0.0f, splitPivot = 0.5f;
    std::array<float, 3> lift{}, gamma{}, gain{};
    float halation = 0.0f;
    float gradientMix = 0.0f;
    float vignette = 0.0f, centerX = 0.0f, centerY = 0.0f, invMaxDist2 = 1.0f;
    float grain = 0.0f;
    int grainCell = 1;
};

Context makeContext(int width, int height, const GradeParams& p) {
    Context c;
    for (int i = 0; i < LUT_SIZE; ++i) {
        c.master[i] = clampByte(p.lutMaster[i] * 255.0f);
        c.lutR[i] = clampByte(p.lut0[i] * 255.0f);
        c.lutG[i] = clampByte(p.lut1[i] * 255.0f);
        c.lutB[i] = clampByte(p.lut2[i] * 255.0f);
    }
    c.til = (p.autoClampTil && p.til > 0.0f && p.til < 400.0f) ? p.til : 0.0f;

    c.temp = p.temp / 100.0f;
    c.tint = p.tint / 100.0f;
    c.vibrance = p.vibrance / 100.0f;
    c.saturation = p.saturation / 100.0f;
    c.hasTempTint = std::fabs(c.temp) > 1e-4f || std::fabs(c.tint) > 1e-4f;
    c.hasVibSat = std::fabs(c.vibrance) > 1e-4f || std::fabs(c.saturation) > 1e-4f;
    c.hasHue = std::fabs(p.hueShift) > 0.5f;
    if (c.hasHue) c.hue = buildHueRotationMatrix(p.hueShift);

    const float mix = p.blackWhite.r + p.blackWhite.g + p.blackWhite.b;
    const float norm = mix > 1e-4f ? 1.0f / mix : 1.0f;
    c.bwR = p.blackWhite.r * norm;
    c.bwG = p.blackWhite.g * norm;
    c.bwB = p.blackWhite.b * norm;

    c.hasSplit = p.splitTone.enabled && (p.splitTone.shadowSat > 0.0f || p.splitTone.highlightSat > 0.0f);
    if (c.hasSplit) {
        hueToRgbUnit(p.splitTone.shadowHue, c.shadowRgb.data());
        hueToRgbUnit(p.splitTone.highlightHue, c.highlightRgb.data());
        c.shadowAmount = std::max(0.0f, p.splitTone.shadowSat) / 100.0f * 0.42f;
        c.highlightAmount = std::max(0.0f, p.splitTone.highlightSat) / 100.0f * 0.42f;
        c.splitPivot = clampf(0.5f - p.splitTone.balance / 200.0f, 0.15f, 0.85f);
    }

    c.lift = wheelVector(p.wheels.liftX, p.wheels.liftY);
    c.gamma = wheelVector(p.wheels.gammaX, p.wheels.gammaY);
    c.gain = wheelVector(p.wheels.gainX, p.wheels.gainY);
    for (const auto* wheel : {&c.lift, &c.gamma, &c.gain}) {
        for (float v : *wheel) c.hasWheels = c.hasWheels || v != 0.0f;
    }

    c.halation = std::max(0.0f, p.grain.halation) / 100.0f;
    c.hasGradientMap = p.gradientMap.enabled && p.gradientMap.mix > 0.0f;
    c.gradientMix = clampf(p.gradientMap.mix / 100.0f, 0.0f, 1.0f);

    c.vignette = p.grain.vignette / 100.0f;
    c.hasVignette = std::fabs(c.vignette) > 1e-4f;
    c.centerX = static_cast<float>(width) * 0.5f;
    c.centerY = static_cast<float>(height) * 0.5f;
    c.invMaxDist2 = 1.0f / std::max(1.0f, c.centerX * c.centerX + c.centerY * c.centerY);

    // Grain cells are 1-3 pixels of the full-resolution photo. In a smaller preview a cell can
    // fall below one pixel; averaging the cells a pixel covers leaves proportionally less noise.
    const float cell = static_cast<float>(std::clamp(p.grain.size, 1, 3)) * clampf(p.pixelScale, 0.001f, 1.0f);
    c.grainCell = std::max(1, static_cast<int>(cell + 0.5f));
    c.grain = std::max(0.0f, p.grain.amount) / 100.0f * 52.0f * std::min(1.0f, cell);
    return c;
}

// One row of pixels as three planes, so that each stage is a plain loop the compiler can vectorize
struct Row {
    float* r;
    float* g;
    float* b;
    int width;
};

void loadCurvesRGB(const uint8_t* src, const Row& row, const Context& c) {
    for (int x = 0; x < row.width; ++x, src += 4) {
        row.r[x] = c.lutR[src[0]];
        row.g[x] = c.lutG[src[1]];
        row.b[x] = c.lutB[src[2]];
    }
}

// Ink share (max - channel) / max of a pixel as a curve index, rounded in whole numbers
inline int inkIndex(int max, int channel) {
    return max > 0 ? (510 * (max - channel) + max) / (2 * max) : 0;
}

void loadCurvesCMYK(const uint8_t* src, const Row& row, const Context& c, const GradeParams& p) {
    for (int x = 0; x < row.width; ++x, src += 4) {
        const int max = std::max(src[0], std::max(src[1], src[2]));
        CMYK ink{p.lut0[inkIndex(max, src[0])] * 100.0f,
                 p.lut1[inkIndex(max, src[1])] * 100.0f,
                 p.lut2[inkIndex(max, src[2])] * 100.0f,
                 p.lut3[255 - max] * 100.0f};
        if (c.til > 0.0f) ink = enforceTIL(ink, c.til, p.maxK);
        const float paper = 255.0f * (1.0f - ink.k / 100.0f);
        row.r[x] = (1.0f - ink.c / 100.0f) * paper;
        row.g[x] = (1.0f - ink.m / 100.0f) * paper;
        row.b[x] = (1.0f - ink.y / 100.0f) * paper;
    }
}

// Photoshop luminosity blend: SetLum followed by ClipColor
void loadLuminosity(const uint8_t* src, const Row& row, const Context& c, bool isCMYK) {
    for (int x = 0; x < row.width; ++x, src += 4) {
        float r = src[0], g = src[1], b = src[2];
        const float y0 = luma(r, g, b);
        const float y1 = isCMYK ? 255.0f - c.master[clampByte(255.0f - y0)]
                                : static_cast<float>(c.master[clampByte(y0)]);
        const float d = y1 - y0;
        r += d; g += d; b += d;
        const float mn = std::min(r, std::min(g, b));
        const float mx = std::max(r, std::max(g, b));
        if (mn < 0.0f && y1 > mn) {
            const float s = y1 / (y1 - mn);
            r = y1 + (r - y1) * s; g = y1 + (g - y1) * s; b = y1 + (b - y1) * s;
        }
        if (mx > 255.0f && mx > y1) {
            const float s = (255.0f - y1) / (mx - y1);
            r = y1 + (r - y1) * s; g = y1 + (g - y1) * s; b = y1 + (b - y1) * s;
        }
        row.r[x] = r; row.g[x] = g; row.b[x] = b;
    }
}

void applyTempTint(const Row& row, const Context& c) {
    const float dr = c.temp * 36.0f + c.tint * 14.0f;
    const float dg = -c.tint * 28.0f;
    const float db = -c.temp * 36.0f + c.tint * 14.0f;
    for (int x = 0; x < row.width; ++x) {
        const float t = 2.0f * luma(row.r[x], row.g[x], row.b[x]) / 255.0f - 1.0f;
        const float w = 1.0f - t * t;
        row.r[x] += dr * w;
        row.g[x] += dg * w;
        row.b[x] += db * w;
    }
}

void applyVibranceSaturation(const Row& row, const Context& c) {
    for (int x = 0; x < row.width; ++x) {
        const float r = row.r[x], g = row.g[x], b = row.b[x];
        const float y = luma(r, g, b);
        const float mx = std::max(r, std::max(g, b));
        const float mn = std::min(r, std::min(g, b));
        const float sat = mx > 0.0f ? (mx - mn) / mx : 0.0f;
        const float skin = ((r > g) & (g > b)) ? 0.65f : 1.0f;
        const float f = 1.0f + c.saturation + c.vibrance * (1.0f - sat) * skin;
        row.r[x] = y + (r - y) * f;
        row.g[x] = y + (g - y) * f;
        row.b[x] = y + (b - y) * f;
    }
}

void applyHue(const Row& row, const Context& c) {
    const auto& m = c.hue;
    for (int x = 0; x < row.width; ++x) {
        const float r = row.r[x], g = row.g[x], b = row.b[x];
        row.r[x] = m[0] * r + m[1] * g + m[2] * b;
        row.g[x] = m[3] * r + m[4] * g + m[5] * b;
        row.b[x] = m[6] * r + m[7] * g + m[8] * b;
    }
}

void applyBlackWhite(const Row& row, const Context& c) {
    for (int x = 0; x < row.width; ++x) {
        const float gray = row.r[x] * c.bwR + row.g[x] * c.bwG + row.b[x] * c.bwB;
        row.r[x] = row.g[x] = row.b[x] = gray;
    }
}

void applySplitTone(const Row& row, const Context& c) {
    const float invLow = 1.0f / c.splitPivot;
    const float invHigh = 1.0f / (1.0f - c.splitPivot);
    for (int x = 0; x < row.width; ++x) {
        const float y = clampf(luma(row.r[x], row.g[x], row.b[x]) / 255.0f, 0.0f, 1.0f);
        const float low = std::max(0.0f, 1.0f - y * invLow);
        const float high = std::max(0.0f, (y - c.splitPivot) * invHigh);
        const float s = low * low * c.shadowAmount;
        const float h = high * high * c.highlightAmount;
        const float keep = 1.0f - s - h; // at most one of the two is above zero
        row.r[x] = row.r[x] * keep + 255.0f * (c.shadowRgb[0] * s + c.highlightRgb[0] * h);
        row.g[x] = row.g[x] * keep + 255.0f * (c.shadowRgb[1] * s + c.highlightRgb[1] * h);
        row.b[x] = row.b[x] * keep + 255.0f * (c.shadowRgb[2] * s + c.highlightRgb[2] * h);
    }
}

void applyWheels(const Row& row, const Context& c) {
    for (int x = 0; x < row.width; ++x) {
        const float y = clampf(luma(row.r[x], row.g[x], row.b[x]) / 255.0f, 0.0f, 1.0f);
        const float lift = (1.0f - y) * (1.0f - y) * 85.0f;
        const float gamma = 4.0f * y * (1.0f - y) * 75.0f;
        const float gain = y * y * 85.0f;
        row.r[x] += c.lift[0] * lift + c.gamma[0] * gamma + c.gain[0] * gain;
        row.g[x] += c.lift[1] * lift + c.gamma[1] * gamma + c.gain[1] * gain;
        row.b[x] += c.lift[2] * lift + c.gamma[2] * gamma + c.gain[2] * gain;
    }
}

void applyHalation(const Row& row, const Context& c) {
    for (int x = 0; x < row.width; ++x) {
        const float y = luma(row.r[x], row.g[x], row.b[x]) / 255.0f;
        const float glow = std::max(0.0f, (y - 0.68f) / 0.32f) * c.halation;
        row.r[x] += glow * 48.0f;
        row.g[x] += glow * 14.0f;
        row.b[x] -= glow * 18.0f;
    }
}

void applySelectiveColor(const Row& row, const SelectiveColorParams& p) {
    // C, M and Y each take the K delta too: that is what black ink does to R, G and B
    const SelectiveDelta* ranges[9] = {&p.reds, &p.yellows, &p.greens, &p.cyans, &p.blues,
                                       &p.magentas, &p.whites, &p.blacks, &p.neutrals};
    float dr[9], dg[9], db[9];
    for (int i = 0; i < 9; ++i) {
        dr[i] = (ranges[i]->c + ranges[i]->k) * 2.55f;
        dg[i] = (ranges[i]->m + ranges[i]->k) * 2.55f;
        db[i] = (ranges[i]->y + ranges[i]->k) * 2.55f;
    }
    for (int x = 0; x < row.width; ++x) {
        const float r = row.r[x] / 255.0f, g = row.g[x] / 255.0f, b = row.b[x] / 255.0f;
        const float mx = std::max(r, std::max(g, b));
        const float mn = std::min(r, std::min(g, b));
        const float w[9] = {
            std::max(0.0f, r - std::max(g, b)),
            std::max(0.0f, std::min(r, g) - b),
            std::max(0.0f, g - std::max(r, b)),
            std::max(0.0f, std::min(g, b) - r),
            std::max(0.0f, b - std::max(r, g)),
            std::max(0.0f, std::min(r, b) - g),
            std::max(0.0f, mn),
            std::max(0.0f, 1.0f - mx),
            std::max(0.0f, 1.0f - (std::fabs(mx - 0.5f) + std::fabs(mn - 0.5f)))};
        float sr = 0.0f, sg = 0.0f, sb = 0.0f;
        for (int i = 0; i < 9; ++i) {
            sr += dr[i] * w[i];
            sg += dg[i] * w[i];
            sb += db[i] * w[i];
        }
        row.r[x] -= sr;
        row.g[x] -= sg;
        row.b[x] -= sb;
    }
}

void applyGradientMap(const Row& row, const Context& c, const GradientMapParams& p) {
    const float keep = 1.0f - c.gradientMix;
    for (int x = 0; x < row.width; ++x) {
        float y = clampf(luma(row.r[x], row.g[x], row.b[x]) / 255.0f, 0.0f, 1.0f);
        y = p.reverse ? 1.0f - y : y;
        const float low = std::min(1.0f, y * 2.0f);          // c0 -> c1 over the darker half
        const float high = std::max(0.0f, y * 2.0f - 1.0f);  // c1 -> c2 over the lighter half
        const auto mapped = [&](int i) {
            return p.c0[i] + (p.c1[i] - p.c0[i]) * low + (p.c2[i] - p.c1[i]) * high;
        };
        row.r[x] = row.r[x] * keep + mapped(0) * c.gradientMix;
        row.g[x] = row.g[x] * keep + mapped(1) * c.gradientMix;
        row.b[x] = row.b[x] * keep + mapped(2) * c.gradientMix;
    }
}

void applySoftProof(const Row& row) {
    for (int x = 0; x < row.width; ++x) {
        const float y = luma(row.r[x], row.g[x], row.b[x]);
        row.r[x] = 12.0f + (y + (row.r[x] - y) * 0.86f) * 0.93f;
        row.g[x] = 12.0f + (y + (row.g[x] - y) * 0.82f) * 0.93f;
        row.b[x] = 14.0f + (y + (row.b[x] - y) * 0.78f) * 0.91f;
    }
}

void applyVignette(const Row& row, int y, const Context& c) {
    const float dy = static_cast<float>(y) - c.centerY;
    for (int x = 0; x < row.width; ++x) {
        const float dx = static_cast<float>(x) - c.centerX;
        const float dist = (dx * dx + dy * dy) * c.invMaxDist2; // 0 center -> 1 corners
        const float f = 1.0f + c.vignette * 0.65f * dist * dist;
        row.r[x] *= f;
        row.g[x] *= f;
        row.b[x] *= f;
    }
}

inline float unitNoise(uint32_t v) { // -1..1
    return static_cast<float>(static_cast<int32_t>(v ^ 0x80000000u)) / 2147483648.0f;
}

void applyGrain(const Row& row, int y, const Context& c, bool mono) {
    const uint32_t cellY = static_cast<uint32_t>(y / c.grainCell) * 668265263u;
    for (int x = 0; x < row.width; ++x) {
        uint32_t seed = (static_cast<uint32_t>(x / c.grainCell) * 374761393u + cellY) ^ 0x5bf03635u;
        seed = (seed ^ (seed >> 13)) * 1274126177u;
        // Film grain peaks in the midtones and stays gentle in pure black and white
        const float t = 2.0f * luma(row.r[x], row.g[x], row.b[x]) / 255.0f - 1.0f;
        const float amp = c.grain * (0.35f + 0.65f * (1.0f - t * t));
        const float n1 = unitNoise(seed ^ (seed >> 16)) * amp;
        const uint32_t s2 = (seed ^ 0x27d4eb2du) * 1597334677u;
        const uint32_t s3 = (s2 ^ 0x165667b1u) * 2246822519u;
        row.r[x] += n1;
        row.g[x] += mono ? n1 : unitNoise(s2 ^ (s2 >> 15)) * amp;
        row.b[x] += mono ? n1 : unitNoise(s3 ^ (s3 >> 16)) * amp;
    }
}

void store(const uint8_t* src, uint8_t* dst, const Row& row) {
    for (int x = 0; x < row.width; ++x, src += 4, dst += 4) {
        const uint8_t alpha = src[3];
        const bool visible = alpha != 0;
        const uint8_t r = visible ? clampByte(row.r[x]) : src[0];
        const uint8_t g = visible ? clampByte(row.g[x]) : src[1];
        const uint8_t b = visible ? clampByte(row.b[x]) : src[2];
        dst[0] = r; dst[1] = g; dst[2] = b; dst[3] = alpha;
    }
}

void gradeRows(const uint8_t* src, uint8_t* dst, int width, int yBegin, int yEnd,
               const GradeParams& p, const Context& c) {
    std::vector<float> planes(static_cast<size_t>(width) * 3);
    const Row row{planes.data(), planes.data() + width, planes.data() + 2 * static_cast<size_t>(width), width};

    for (int y = yBegin; y < yEnd; ++y) {
        const size_t offset = static_cast<size_t>(y) * static_cast<size_t>(width) * 4;
        const uint8_t* in = src + offset;

        if (p.luminosityOnly) loadLuminosity(in, row, c, p.isCMYK);
        else if (p.isCMYK) loadCurvesCMYK(in, row, c, p);
        else loadCurvesRGB(in, row, c);

        if (c.hasTempTint) applyTempTint(row, c);
        if (c.hasVibSat) applyVibranceSaturation(row, c);
        if (c.hasHue) applyHue(row, c);
        if (p.blackWhite.enabled) applyBlackWhite(row, c);
        if (c.hasSplit) applySplitTone(row, c);
        if (c.hasWheels) applyWheels(row, c);
        if (c.halation > 0.0f) applyHalation(row, c);
        if (p.selective.active) applySelectiveColor(row, p.selective);
        if (c.hasGradientMap) applyGradientMap(row, c, p.gradientMap);
        if (p.softProofCmyk) applySoftProof(row);
        if (c.hasVignette) applyVignette(row, y, c);
        if (c.grain > 0.0f) applyGrain(row, y, c, p.grain.mono);

        store(in, dst + offset, row);
    }
}
} // namespace

void gradeRGBA(const uint8_t* src, uint8_t* dst, int width, int height, const GradeParams& params) {
    if (!src || !dst || width <= 0 || height <= 0) return;
    const Context context = makeContext(width, height, params);
    const long long pixels = static_cast<long long>(width) * height;
    const int parts = static_cast<int>(std::min<long long>(workerCount(), pixels / MIN_PIXELS_PER_THREAD + 1));
    parallelRanges(height, parts, [&](int, int begin, int end) {
        gradeRows(src, dst, width, begin, end, params, context);
    });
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
