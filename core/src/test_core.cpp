#include "tinta_core.hpp"

#include <cassert>
#include <cmath>
#include <iostream>
#include <vector>

int main() {
    // 1. Monotone spline zero-overshoot test
    auto lut = tinta::buildLUT({{0.0f, 0.0f}, {0.25f, 0.1f}, {0.75f, 0.9f}, {1.0f, 1.0f}}, false, false);
    for (int i = 1; i < tinta::LUT_SIZE; ++i) {
        assert(lut[i] >= lut[i - 1] - 1e-5f);
        assert(lut[i] >= 0.0f && lut[i] <= 1.0f);
    }

    // 2. 5% quantization test
    auto lut5 = tinta::buildLUT({{0.0f, 0.0f}, {0.5f, 0.62f}, {1.0f, 1.0f}}, false, true);
    for (int i = 0; i < tinta::LUT_SIZE; ++i) {
        float pct = lut5[i] * 100.0f;
        float rem = std::fabs(pct - std::round(pct / 5.0f) * 5.0f);
        assert(rem < 1e-3f);
    }

    // 3. 2-Stage Hue-Invariant GCR Total Ink Limit test
    tinta::CMYK clamped = tinta::enforceTIL({90.0f, 90.0f, 90.0f, 80.0f}, 300.0f, 100.0f);
    float total = clamped.c + clamped.m + clamped.y + clamped.k;
    assert(total <= 300.05f);
    assert(clamped.k >= 80.0f); // Stage 1 transfers neutral CMY to K first

    // 4. RGBA pixel grading + Selective Color + Gradient Map + Grain
    std::vector<uint8_t> src = {
        220, 30, 30, 255,
        20, 40, 230, 255,
        0, 0, 0, 255,
        255, 255, 255, 255
    };
    std::vector<uint8_t> dst(src.size());
    tinta::GradeParams p{};
    for (int i = 0; i < tinta::LUT_SIZE; ++i) {
        float lin = static_cast<float>(i) / 255.0f;
        p.lutMaster[i] = p.lut0[i] = p.lut1[i] = p.lut2[i] = p.lut3[i] = lin;
    }
    p.selective.active = true;
    p.selective.reds.c = 40.0f;
    tinta::gradeRGBA(src.data(), dst.data(), 2, 2, p);
    assert(dst[0] < src[0] - 40); // Red lost R when Cyan added to Reds
    assert(dst[4] == 20 && dst[5] == 40 && dst[6] == 230); // Pure Blue untouched

    // 5. Histogram extraction
    auto hist = tinta::extractHistogramRGBA(src.data(), 2, 2);
    assert(hist.r[63] >= 1);
    assert(hist.b[63] >= 1);

    std::cout << "All C++20 core unit tests passed!\n";
    return 0;
}
