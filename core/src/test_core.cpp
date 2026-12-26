#include "tinta/acv_codec.hpp"
#include "tinta/color_spaces.hpp"
#include "tinta/curves.hpp"
#include "tinta/pixel_pipeline.hpp"
#include "tinta/preflight.hpp"

#include <cassert>
#include <cmath>
#include <iostream>
#include <vector>

int main() {
    // 1. sRGB <-> CIE Lab & Oklab round-trip accuracy
    tinta::RGB sample{0.82f, 0.34f, 0.19f};
    tinta::RGB fromLab = tinta::labToRgb(tinta::rgbToLab(sample));
    assert(std::fabs(fromLab.r - sample.r) < 1e-3f);
    assert(std::fabs(fromLab.g - sample.g) < 1e-3f);
    assert(std::fabs(fromLab.b - sample.b) < 1e-3f);

    tinta::RGB fromOk = tinta::oklabToRgb(tinta::oklchToOklab(tinta::oklabToOklch(tinta::rgbToOklab(sample))));
    assert(std::fabs(fromOk.r - sample.r) < 1e-3f);
    assert(std::fabs(fromOk.g - sample.g) < 1e-3f);
    assert(std::fabs(fromOk.b - sample.b) < 1e-3f);

    // 2. CIEDE2000 & WCAG 2.1 contrast ratio
    assert(tinta::deltaE2000(tinta::rgbToLab(sample), tinta::rgbToLab(sample)) < 1e-4f);
    assert(tinta::deltaE2000(tinta::rgbToLab({1, 0, 0}), tinta::rgbToLab({0, 0, 1})) > 40.0f);
    assert(tinta::wcagContrastRatio({0, 0, 0}, {1, 1, 1}) > 20.9f);

    // 3. Monotone spline zero-overshoot & 5% print quantization
    auto lut = tinta::buildLUT({{0.0f, 0.0f}, {0.25f, 0.1f}, {0.75f, 0.9f}, {1.0f, 1.0f}}, false, false);
    for (int i = 1; i < tinta::LUT_SIZE; ++i) {
        assert(lut[i] >= lut[i - 1] - 1e-5f);
        assert(lut[i] >= 0.0f && lut[i] <= 1.0f);
    }
    auto lut5 = tinta::buildLUT({{0.0f, 0.0f}, {0.5f, 0.62f}, {1.0f, 1.0f}}, false, true);
    for (int i = 0; i < tinta::LUT_SIZE; ++i) {
        float pct = lut5[i] * 100.0f;
        assert(std::fabs(pct - std::round(pct / 5.0f) * 5.0f) < 1e-3f);
    }

    // 4. Photoshop .acv binary round-trip & 3D .cube LUT export
    tinta::ACVFile acvIn;
    acvIn.curves = {
        {{0.0f, 0.0f}, {0.25f, 0.18f}, {0.75f, 0.82f}, {1.0f, 1.0f}},
        {{0.0f, 0.0f}, {1.0f, 1.0f}},
        {{0.0f, 0.0f}, {1.0f, 1.0f}},
        {{0.0f, 0.0f}, {1.0f, 1.0f}},
        {{0.0f, 0.0f}, {1.0f, 1.0f}}
    };
    auto bytes = tinta::encodeACV(acvIn);
    tinta::ACVFile acvOut;
    assert(tinta::decodeACV(bytes.data(), bytes.size(), acvOut));
    assert(acvOut.curves.size() == 5);
    assert(acvOut.curves[0].size() == 4);

    auto cubeStr = tinta::exportCubeLUT3D("Tinta Test", lut, lut, lut, 5);
    assert(cubeStr.find("LUT_3D_SIZE 5") != std::string::npos);

    // 5. 2-Stage Hue-Invariant GCR Total Ink Limit & Effective PPI
    tinta::CMYK clamped = tinta::enforceTIL({90.0f, 90.0f, 90.0f, 80.0f}, 300.0f, 100.0f);
    assert((clamped.c + clamped.m + clamped.y + clamped.k) <= 300.05f);
    assert(clamped.k >= 80.0f);
    assert(tinta::computeEffectivePPI(3000, 3000, 720.0f, 720.0f) == 300);

    // 6. Multi-threaded RGBA grading + Selective Color + Dominant Palette extraction
    std::vector<uint8_t> src = {
        220, 30, 30, 255,
        20, 40, 230, 255,
        0, 0, 0, 255,
        255, 255, 255, 255
    };
    std::vector<uint8_t> dst(src.size());
    tinta::GradeParams p{};
    p.lutMaster = p.lut0 = p.lut1 = p.lut2 = p.lut3 = tinta::identityLUT();
    p.selective.active = true;
    p.selective.reds.c = 40.0f;
    tinta::gradeRGBA(src.data(), dst.data(), 2, 2, p);
    assert(dst[0] < src[0] - 40);
    assert(dst[4] == 20 && dst[5] == 40 && dst[6] == 230);

    auto pal = tinta::extractDominantPalette(src.data(), 2, 2, 4);
    assert(pal.size() == 4);

    std::cout << "All modular C++20 core unit tests passed!\n";
    return 0;
}
