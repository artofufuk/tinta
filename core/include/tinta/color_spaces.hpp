#pragma once

#include <array>
#include <cstdint>

namespace tinta {

struct RGB {
    float r = 0.0f; // 0..1
    float g = 0.0f; // 0..1
    float b = 0.0f; // 0..1
};

struct CMYK {
    float c = 0.0f; // 0..100
    float m = 0.0f; // 0..100
    float y = 0.0f; // 0..100
    float k = 0.0f; // 0..100
};

struct Lab {
    float l = 0.0f; // 0..100
    float a = 0.0f; // -128..127
    float b = 0.0f; // -128..127
};

struct Oklab {
    float l = 0.0f; // 0..1
    float a = 0.0f;
    float b = 0.0f;
};

struct Oklch {
    float l = 0.0f;
    float c = 0.0f;
    float h = 0.0f; // degrees 0..360
};

inline float clampf(float v, float lo, float hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

inline uint8_t clampByte(float v) {
    if (!(v > 0.0f)) return 0; // also NaN
    if (v >= 255.0f) return 255;
    return static_cast<uint8_t>(v + 0.5f);
}

// sRGB <-> Linear RGB (IEC 61966-2-1)
float srgbToLinear(float c);
float linearToSrgb(float c);
RGB srgbToLinear(RGB c);
RGB linearToSrgb(RGB c);

// Perceptual color spaces: CIE Lab (D65), Oklab, Oklch
Lab rgbToLab(RGB srgb);
RGB labToRgb(Lab lab);
Oklab rgbToOklab(RGB srgb);
RGB oklabToRgb(Oklab ok);
Oklch oklabToOklch(Oklab ok);
Oklab oklchToOklab(Oklch lch);

// CIEDE2000 perceptual color difference (Delta E 2000)
float deltaE2000(Lab lab1, Lab lab2);

// WCAG 2.1 relative luminance & contrast ratio (1.0 .. 21.0)
float relativeLuminance(RGB srgb);
float wcagContrastRatio(RGB a, RGB b);

// Hue helpers & CMYK prepress conversions
void hueToRgbUnit(float hDeg, float out[3]);
CMYK rgbToCmyk(RGB srgb);
RGB cmykToRgb(CMYK cmyk);

// 2-stage hue-invariant GCR + proportional CMY Total Ink Limit (TIL/TAC) enforcement
CMYK enforceTIL(CMYK in, float til, float maxK = 100.0f);

// Hue rotation matrix around luminance axis (Rodrigues)
std::array<float, 9> buildHueRotationMatrix(float degrees);

} // namespace tinta
