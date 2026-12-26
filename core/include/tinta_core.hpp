#pragma once

#include <array>
#include <cstdint>
#include <vector>

namespace tinta {

constexpr int LUT_SIZE = 256;
constexpr int HIST_BINS = 64;

struct Point2D {
    float x;
    float y;
};

struct CMYK {
    float c; // 0..100
    float m; // 0..100
    float y; // 0..100
    float k; // 0..100
};

struct LevelsParams {
    float blackIn = 0.0f;    // 0..50
    float gamma = 1.0f;      // 0.3..2.5
    float whiteIn = 0.0f;    // 0..50
    float shadows = 0.0f;    // -100..100
    float highlights = 0.0f; // -100..100
};

struct WheelParams {
    float liftX = 0.0f, liftY = 0.0f;
    float gammaX = 0.0f, gammaY = 0.0f;
    float gainX = 0.0f, gainY = 0.0f;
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
    int size = 1;          // 1..3
    bool mono = true;
    float vignette = 0.0f; // -100..100
    float halation = 0.0f; // 0..100
};

struct GradeParams {
    bool isCMYK = false;
    bool linear = false;
    bool step5 = false;
    bool luminosityOnly = false;
    bool bwEnabled = false;
    bool softProofCmyk = false;
    bool autoClampTil = false;
    float til = 400.0f;
    float maxK = 100.0f;
    float hueShift = 0.0f;
    float temp = 0.0f;
    float tint = 0.0f;
    float vibrance = 0.0f;
    float saturation = 0.0f;

    std::array<float, LUT_SIZE> lutMaster{};
    std::array<float, LUT_SIZE> lut0{}; // R or C
    std::array<float, LUT_SIZE> lut1{}; // G or M
    std::array<float, LUT_SIZE> lut2{}; // B or Y
    std::array<float, LUT_SIZE> lut3{}; // K (CMYK)

    LevelsParams levels{};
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

// Spline & LUT functions
std::array<float, LUT_SIZE> buildLUT(const std::vector<Point2D>& points, bool linear, bool step5);
std::array<float, LUT_SIZE> composeLUTs(const std::array<float, LUT_SIZE>& ch, const std::array<float, LUT_SIZE>& master, bool step5);
std::array<float, LUT_SIZE> applyToneModifiers(const std::array<float, LUT_SIZE>& lut, const LevelsParams& mods, bool isCMYK);

// 2-Stage Hue-Invariant GCR Total Ink Limit enforcement
CMYK enforceTIL(CMYK in, float til, float maxK = 100.0f);

// High-speed RGBA pixel buffer grading & histogram extraction
void gradeRGBA(const uint8_t* src, uint8_t* dst, int width, int height, const GradeParams& p);
Histogram64 extractHistogramRGBA(const uint8_t* src, int width, int height);

} // namespace tinta
