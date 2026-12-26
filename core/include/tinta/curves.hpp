#pragma once

#include <array>
#include <cstdint>
#include <vector>

namespace tinta {

constexpr int LUT_SIZE = 256;
constexpr int HIST_BINS = 64;

struct Point2D {
    float x = 0.0f;
    float y = 0.0f;
};

struct LevelsParams {
    float blackIn = 0.0f;    // 0..50
    float gamma = 1.0f;      // 0.3..2.5
    float whiteIn = 0.0f;    // 0..50
    float shadows = 0.0f;    // -100..100
    float highlights = 0.0f; // -100..100
};

float quantize5(float v);
std::array<float, LUT_SIZE> identityLUT();
std::array<float, LUT_SIZE> buildLUT(const std::vector<Point2D>& points, bool linear, bool step5);
std::array<float, LUT_SIZE> composeLUTs(const std::array<float, LUT_SIZE>& ch,
                                        const std::array<float, LUT_SIZE>& master,
                                        bool step5);
std::array<float, LUT_SIZE> applyToneModifiers(const std::array<float, LUT_SIZE>& lut,
                                               const LevelsParams& mods,
                                               bool isCMYK);
std::vector<Point2D> computeAutoContrastCurve(const std::array<uint32_t, HIST_BINS>& histogram,
                                              float clipPercent = 0.01f);

} // namespace tinta
