#pragma once

#include "tinta/color_spaces.hpp"
#include "tinta/curves.hpp"

#include <array>
#include <cstdint>

namespace tinta {

struct WheelParams {
    float liftX = 0.0f, liftY = 0.0f;
    float gammaX = 0.0f, gammaY = 0.0f;
    float gainX = 0.0f, gainY = 0.0f;
};

struct BlackWhiteParams {
    bool enabled = false;
    float r = 0.30f, g = 0.59f, b = 0.11f; // channel mixer weights, normalized before use
};

struct SplitToneParams {
    bool enabled = false;
    float shadowHue = 210.0f;   // degrees
    float shadowSat = 0.0f;     // 0..100
    float highlightHue = 40.0f; // degrees
    float highlightSat = 0.0f;  // 0..100
    float balance = 0.0f;       // -100..100
};

struct SelectiveDelta {
    float c = 0.0f, m = 0.0f, y = 0.0f, k = 0.0f;
};

struct SelectiveColorParams {
    bool active = false;
    SelectiveDelta reds, yellows, greens, cyans, blues, magentas, whites, neutrals, blacks;
};

struct GradientMapParams {
    bool enabled = false;
    bool reverse = false;
    float mix = 100.0f;
    std::array<float, 3> c0 = {22.0f, 34.0f, 56.0f};
    std::array<float, 3> c1 = {200.0f, 90.0f, 106.0f};
    std::array<float, 3> c2 = {245.0f, 230.0f, 200.0f};
};

struct GrainParams {
    float amount = 0.0f;   // 0..100
    int size = 1;          // 1..3 pixels of the full-resolution photo
    bool mono = true;
    float vignette = 0.0f; // -100..100
    float halation = 0.0f; // 0..100
};

struct GradeParams {
    bool isCMYK = false;
    bool luminosityOnly = false;
    bool softProofCmyk = false;
    bool autoClampTil = false;
    float til = 400.0f;
    float maxK = 100.0f;
    float hueShift = 0.0f;
    float temp = 0.0f;
    float tint = 0.0f;
    float vibrance = 0.0f;
    float saturation = 0.0f;
    float pixelScale = 1.0f; // graded pixels per full-resolution pixel (below 1 for a preview)

    std::array<float, LUT_SIZE> lutMaster{};
    std::array<float, LUT_SIZE> lut0{}; // R or C
    std::array<float, LUT_SIZE> lut1{}; // G or M
    std::array<float, LUT_SIZE> lut2{}; // B or Y
    std::array<float, LUT_SIZE> lut3{}; // K (CMYK)

    BlackWhiteParams blackWhite{};
    SplitToneParams splitTone{};
    WheelParams wheels{};
    SelectiveColorParams selective{};
    GradientMapParams gradientMap{};
    GrainParams grain{};
};

struct Histogram64 {
    std::array<uint32_t, HIST_BINS> master{};
    std::array<uint32_t, HIST_BINS> r{}, g{}, b{};
    std::array<uint32_t, HIST_BINS> c{}, m{}, y{}, k{};
};

// Multi-threaded RGBA pixel grading. `dst` may be the same buffer as `src`.
// The stages, their order and their constants are those of gradeImageData in
// client/js/raster-engine.js; tests/native-core.test.mjs holds the two together.
void gradeRGBA(const uint8_t* src, uint8_t* dst, int width, int height, const GradeParams& params);

// 64-bin histogram extraction
Histogram64 extractHistogramRGBA(const uint8_t* src, int width, int height);

} // namespace tinta
