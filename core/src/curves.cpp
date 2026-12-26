#include "tinta/curves.hpp"
#include "tinta/color_spaces.hpp"

#include <algorithm>
#include <cmath>

namespace tinta {

float quantize5(float v) {
    return clampf(std::round(v * 20.0f) * 0.05f, 0.0f, 1.0f);
}

std::array<float, LUT_SIZE> identityLUT() {
    std::array<float, LUT_SIZE> lut{};
    for (int i = 0; i < LUT_SIZE; ++i) {
        lut[i] = static_cast<float>(i) / static_cast<float>(LUT_SIZE - 1);
    }
    return lut;
}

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

std::vector<Point2D> computeAutoContrastCurve(const std::array<uint32_t, HIST_BINS>& histogram,
                                              float clipPercent) {
    uint64_t total = 0;
    for (auto v : histogram) total += v;
    if (total == 0) return {{0.0f, 0.0f}, {1.0f, 1.0f}};

    double lowTarget = static_cast<double>(total) * clipPercent;
    double highTarget = static_cast<double>(total) * (1.0 - clipPercent);
    uint64_t acc = 0;
    int lowIdx = 0, highIdx = HIST_BINS - 1;

    for (int i = 0; i < HIST_BINS; ++i) {
        acc += histogram[i];
        if (static_cast<double>(acc) >= lowTarget) { lowIdx = i; break; }
    }
    acc = 0;
    for (int i = 0; i < HIST_BINS; ++i) {
        acc += histogram[i];
        if (static_cast<double>(acc) >= highTarget) { highIdx = i; break; }
    }

    float x0 = clampf(static_cast<float>(lowIdx) / static_cast<float>(HIST_BINS - 1), 0.0f, 0.85f);
    float x1 = clampf(static_cast<float>(highIdx) / static_cast<float>(HIST_BINS - 1), std::max(0.15f, x0 + 0.05f), 1.0f);
    return {{std::round(x0 * 100.0f) / 100.0f, 0.0f}, {std::round(x1 * 100.0f) / 100.0f, 1.0f}};
}

} // namespace tinta
