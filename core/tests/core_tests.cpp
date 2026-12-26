#include "tinta/acv_codec.hpp"
#include "tinta/color_spaces.hpp"
#include "tinta/curves.hpp"
#include "tinta/deflate.hpp"
#include "tinta/grade_header.hpp"
#include "tinta/pixel_pipeline.hpp"
#include "tinta/png_writer.hpp"
#include "tinta/preflight.hpp"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <iterator>
#include <string>
#include <vector>

// Checks stay active in release builds, where assert() compiles to nothing
static int failures = 0;
#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            std::printf("  %s:%d: %s\n", __FILE__, __LINE__, #condition); \
            ++failures; \
        } \
    } while (false)

namespace {

using namespace tinta;

bool near(float a, float b, float tolerance) { return std::fabs(a - b) <= tolerance; }

bool near(RGB a, RGB b, float tolerance) {
    return near(a.r, b.r, tolerance) && near(a.g, b.g, tolerance) && near(a.b, b.b, tolerance);
}

GradeParams neutralParams() { return parseGradeHeader("mode=RGB"); }

std::vector<uint8_t> grade(const std::vector<uint8_t>& src, int width, int height, const GradeParams& p) {
    std::vector<uint8_t> dst(src.size());
    gradeRGBA(src.data(), dst.data(), width, height, p);
    return dst;
}

std::vector<uint8_t> testImage(int width, int height) {
    std::vector<uint8_t> px;
    uint32_t seed = 1;
    for (int i = 0; i < width * height * 4; ++i) {
        seed = seed * 1664525u + 1013904223u;
        px.push_back(i % 4 == 3 ? 255 : static_cast<uint8_t>(seed >> 24));
    }
    return px;
}

void colorSpacesRoundTrip() {
    const RGB sample{0.82f, 0.34f, 0.19f};
    CHECK(near(labToRgb(rgbToLab(sample)), sample, 1e-3f));
    CHECK(near(oklabToRgb(oklchToOklab(oklabToOklch(rgbToOklab(sample)))), sample, 1e-3f));
    CHECK(near(cmykToRgb(rgbToCmyk(sample)), sample, 1e-5f));
}

void deltaE2000MatchesPublishedPairs() {
    // Sharma, Wu and Dalal (2005), "The CIEDE2000 Color-Difference Formula", Table 1
    struct Pair {
        Lab a, b;
        float expected;
    };
    const Pair pairs[] = {
        {{50.0f, 2.6772f, -79.7751f}, {50.0f, 0.0f, -82.7485f}, 2.0425f},
        {{50.0f, -1.3802f, -84.2814f}, {50.0f, 0.0f, -82.7485f}, 1.0f},
        {{50.0f, 0.0f, 0.0f}, {50.0f, -1.0f, 2.0f}, 2.3669f},
        {{50.0f, 2.49f, -0.001f}, {50.0f, -2.49f, 0.0009f}, 7.1792f},
        {{50.0f, 2.49f, -0.001f}, {50.0f, -2.49f, 0.0011f}, 7.2195f},
        {{50.0f, 2.5f, 0.0f}, {50.0f, 0.0f, -2.5f}, 4.3065f},
        {{50.0f, 2.5f, 0.0f}, {73.0f, 25.0f, -18.0f}, 27.1492f},
        {{50.0f, 2.5f, 0.0f}, {56.0f, -27.0f, -3.0f}, 31.9030f},
        {{60.2574f, -34.0099f, 36.2677f}, {60.4626f, -34.1751f, 39.4387f}, 1.2644f},
        {{22.7233f, 20.0904f, -46.6940f}, {23.0331f, 14.9730f, -42.5619f}, 2.0373f},
        {{90.8027f, -2.0831f, 1.4410f}, {91.1528f, -1.6435f, 0.0447f}, 1.4441f},
        {{2.0776f, 0.0795f, -1.1350f}, {0.9033f, -0.0636f, -0.5514f}, 0.9082f},
    };
    for (const Pair& p : pairs) {
        CHECK(near(deltaE2000(p.a, p.b), p.expected, 2e-3f));
        CHECK(near(deltaE2000(p.b, p.a), p.expected, 2e-3f));
    }
    CHECK(wcagContrastRatio({0, 0, 0}, {1, 1, 1}) > 20.9f);
}

void curvesStayMonotoneAndQuantize() {
    const auto lut = buildLUT({{0.0f, 0.0f}, {0.25f, 0.1f}, {0.75f, 0.9f}, {1.0f, 1.0f}}, false, false);
    for (size_t i = 1; i < lut.size(); ++i) {
        CHECK(lut[i] >= lut[i - 1] - 1e-5f);
        CHECK(lut[i] >= 0.0f && lut[i] <= 1.0f);
    }
    for (float v : buildLUT({{0.0f, 0.0f}, {0.5f, 0.62f}, {1.0f, 1.0f}}, false, true)) {
        CHECK(near(v * 20.0f, std::round(v * 20.0f), 1e-4f));
    }
}

void acvRoundTripsAndRejectsDamage() {
    ACVFile in;
    in.curves.assign(5, {{0.0f, 0.0f}, {1.0f, 1.0f}});
    in.curves[0] = {{0.0f, 0.0f}, {0.25f, 0.18f}, {0.75f, 0.82f}, {1.0f, 1.0f}};
    const auto bytes = encodeACV(in);
    ACVFile out;
    CHECK(decodeACV(bytes.data(), bytes.size(), out));
    CHECK(out.curves.size() == 5 && out.curves[0].size() == 4);
    CHECK(near(out.curves[0][1].y, 0.18f, 0.003f));
    for (size_t size = 0; size < bytes.size(); ++size) CHECK(!decodeACV(bytes.data(), size, out));
}

void cubeListsRedFastest() {
    const auto id = identityLUT();
    const auto cube = exportCubeLUT3D("Tinta Test", id, id, id, 5);
    CHECK(cube.find("LUT_3D_SIZE 5") != std::string::npos);
    CHECK(cube.find("0.000000 0.000000 0.000000\n0.250000 0.000000 0.000000\n") != std::string::npos);
}

void inkLimitKeepsBlackAndHue() {
    const CMYK clamped = enforceTIL({90.0f, 90.0f, 90.0f, 80.0f}, 300.0f, 100.0f);
    CHECK(clamped.c + clamped.m + clamped.y + clamped.k <= 300.05f);
    CHECK(clamped.k >= 80.0f);
    const CMYK tinted = enforceTIL({100.0f, 80.0f, 0.0f, 90.0f}, 240.0f, 90.0f);
    CHECK(near(tinted.m / tinted.c, 0.8f, 1e-4f) && near(tinted.k, 90.0f, 1e-4f));
    CHECK(computeEffectivePPI(3000, 3000, 720.0f, 720.0f) == 300);
}

void neutralGradeChangesNothing() {
    const auto src = testImage(300, 200);
    CHECK(grade(src, 300, 200, neutralParams()) == src);
}

void gradingInPlaceAndInOneThreadGivesTheSamePixels() {
    GradeParams p = parseGradeHeader("mode=CMYK;autoTil=1;til=240;temp=20;hue=15;vib=30;gr=40,2,0,-30,20;wh=0.3,0.2,0,0,0,0");
    const auto src = testImage(700, 400);
    const auto separate = grade(src, 700, 400, p);
    auto inPlace = src;
    gradeRGBA(inPlace.data(), inPlace.data(), 700, 400, p);
    CHECK(inPlace == separate);
    // Rows on their own are too small to be split; without vignette and grain they do not depend on y
    p.grain = {};
    const auto whole = grade(src, 700, 400, p);
    for (int y = 0; y < 400; y += 57) {
        const auto begin = static_cast<std::ptrdiff_t>(y) * 700 * 4;
        const std::vector<uint8_t> row(src.begin() + begin, src.begin() + begin + 700 * 4);
        CHECK(std::memcmp(grade(row, 700, 1, p).data(), whole.data() + begin, row.size()) == 0);
    }
}

void selectiveColorTouchesOnlyItsRange() {
    const std::vector<uint8_t> src = {220, 30, 30, 255, 20, 40, 230, 255, 0, 0, 0, 0, 255, 255, 255, 255};
    const auto dst = grade(src, 2, 2, parseGradeHeader("mode=RGB;sel_reds=40,0,0,0"));
    CHECK(dst[0] < src[0] - 40);
    CHECK(std::memcmp(dst.data() + 4, src.data() + 4, 12) == 0);
    CHECK(extractDominantPalette(src.data(), 2, 2, 4).size() == 3);
}

void grainWeakensInASmallPreview() {
    const std::vector<uint8_t> gray(64 * 64 * 4, 128);
    const auto spread = [&](const char* header) {
        double sum = 0;
        const auto out = grade(gray, 64, 64, parseGradeHeader(header));
        for (size_t i = 0; i < out.size(); i += 4) sum += std::pow(out[i] - 128.0, 2);
        return std::sqrt(sum / (64.0 * 64.0));
    };
    const double full = spread("mode=RGB;gr=50,1,1,0,0");
    const double quarter = spread("mode=RGB;gr=50,1,1,0,0;scale=0.25");
    CHECK(full > 10.0 && std::fabs(quarter / full - 0.25) < 0.05);
}

void headerIgnoresDamagedValues() {
    const GradeParams p = parseGradeHeader("mode=CMYK;temp=nan;til=300;lut0=0,1;gm=1,2;sel_reds=1,2,3;;=;x;bw=0.5,0.3,0.2");
    CHECK(p.isCMYK && p.temp == 0.0f && p.til == 300.0f);
    CHECK(near(p.lut0[128], 128.0f / 255.0f, 1e-6f));
    CHECK(!p.gradientMap.enabled && !p.selective.active && p.blackWhite.enabled);
}

void checksumsMatchKnownValues() {
    const auto* text = reinterpret_cast<const uint8_t*>("123456789");
    CHECK(crc32(text, 9) == 0xcbf43926u);
    CHECK(crc32(text + 4, 5, crc32(text, 4)) == 0xcbf43926u);
    CHECK(adler32(text, 9) == 0x091e01deu);
    CHECK(adler32Combine(adler32(text, 4), adler32(text + 4, 5), 5) == 0x091e01deu);
}

void pngDropsAnOpaqueAlphaChannel() {
    auto px = testImage(40, 30);
    const auto opaque = encodePNG(px.data(), 40, 30, {Effort::Fast, 11811});
    px[3] = 10;
    const auto clear = encodePNG(px.data(), 40, 30, {Effort::Small, 0});
    CHECK(opaque.size() > 60 && opaque[25] == 2 && std::memcmp(opaque.data() + 37, "pHYs", 4) == 0);
    CHECK(clear.size() > 60 && clear[25] == 6 && std::memcmp(clear.data() + 37, "IDAT", 4) == 0);
    CHECK(encodePNG(px.data(), 0, 30, {}).empty());
}

} // namespace

int main() {
    const struct {
        const char* name;
        void (*run)();
    } tests[] = {
        {"color spaces round trip", colorSpacesRoundTrip},
        {"CIEDE2000 matches the published pairs", deltaE2000MatchesPublishedPairs},
        {"curves stay monotone and quantize to 5%", curvesStayMonotoneAndQuantize},
        {"ACV round trip, damaged files rejected", acvRoundTripsAndRejectsDamage},
        {"cube file lists red fastest", cubeListsRedFastest},
        {"ink limit keeps black and hue", inkLimitKeepsBlackAndHue},
        {"neutral grade changes nothing", neutralGradeChangesNothing},
        {"in place and threaded grading agree", gradingInPlaceAndInOneThreadGivesTheSamePixels},
        {"selective color touches only its range", selectiveColorTouchesOnlyItsRange},
        {"grain weakens in a small preview", grainWeakensInASmallPreview},
        {"header ignores damaged values", headerIgnoresDamagedValues},
        {"checksums match known values", checksumsMatchKnownValues},
        {"PNG drops an opaque alpha channel", pngDropsAnOpaqueAlphaChannel},
    };
    int failedTests = 0;
    for (const auto& test : tests) {
        const int before = failures;
        test.run();
        const bool ok = failures == before;
        failedTests += ok ? 0 : 1;
        std::printf("%s %s\n", ok ? "ok    " : "FAILED", test.name);
    }
    std::printf("%zu tests, %d failed\n", std::size(tests), failedTests);
    return failedTests == 0 ? 0 : 1;
}
