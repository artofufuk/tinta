#include "tinta/grade_header.hpp"
#include "tinta/pixel_pipeline.hpp"
#include "tinta/png_writer.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <new>
#include <string>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {

enum ExitCode { OK = 0, USAGE = 1, BAD_SIZE = 2, BAD_HEADER = 3, SHORT_INPUT = 4, WRITE_FAILED = 5, NO_MEMORY = 6 };

constexpr size_t MAX_HEADER = 1 << 20;

int usage() {
    std::fputs("Usage: tinta-core <command>\n"
               "  version                                    print the version and protocol\n"
               "  bench                                      time a grade and a PNG on a test photo\n"
               "  grade-rgba <width> <height>                stdin: header line + RGBA, stdout: RGBA\n"
               "  grade-png <width> <height> <fast|small> <pixels per meter>\n"
               "                                             stdin: header line + RGBA, stdout: PNG\n",
               stderr);
    return USAGE;
}

int parseSize(const char* s) {
    char* end = nullptr;
    const long v = std::strtol(s, &end, 10);
    return *s && !*end && v > 0 && v <= 1000000 ? static_cast<int>(v) : 0;
}

bool readHeader(std::string& header) {
    int c;
    while ((c = std::getchar()) != EOF && c != '\n') {
        if (header.size() >= MAX_HEADER) return false;
        header.push_back(static_cast<char>(c));
    }
    return c == '\n';
}

bool writeAll(const std::vector<uint8_t>& data) {
    return std::fwrite(data.data(), 1, data.size(), stdout) == data.size() && std::fflush(stdout) == 0;
}

int grade(int argc, char** argv, bool asPng) {
    if (argc < (asPng ? 6 : 4)) return usage();
    const int width = parseSize(argv[2]), height = parseSize(argv[3]);
    if (!width || !height) return BAD_SIZE;
#ifdef _WIN32
    // Text mode would translate line endings inside the pixels
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    std::string header;
    if (!readHeader(header)) return BAD_HEADER;
    const tinta::GradeParams params = tinta::parseGradeHeader(header);

    std::vector<uint8_t> pixels(static_cast<size_t>(width) * static_cast<size_t>(height) * 4);
    if (std::fread(pixels.data(), 1, pixels.size(), stdin) != pixels.size()) return SHORT_INPUT;
    tinta::gradeRGBA(pixels.data(), pixels.data(), width, height, params);
    if (!asPng) return writeAll(pixels) ? OK : WRITE_FAILED;

    tinta::PngOptions options;
    options.effort = std::string_view(argv[4]) == "fast" ? tinta::Effort::Fast : tinta::Effort::Small;
    options.pixelsPerMeter = static_cast<uint32_t>(std::max(0L, std::strtol(argv[5], nullptr, 10)));
    const auto png = tinta::encodePNG(pixels.data(), width, height, options);
    if (png.empty()) return BAD_SIZE;
    return writeAll(png) ? OK : WRITE_FAILED;
}

int bench() {
    const int width = 1200, height = 900;
    std::vector<uint8_t> photo(static_cast<size_t>(width) * height * 4);
    for (size_t i = 0; i < photo.size(); i += 4) {
        photo[i] = static_cast<uint8_t>(i);
        photo[i + 1] = static_cast<uint8_t>(i >> 2);
        photo[i + 2] = static_cast<uint8_t>(i >> 4);
        photo[i + 3] = 255;
    }
    tinta::GradeParams p;
    p.lutMaster = tinta::buildLUT({{0, 0}, {0.25f, 0.18f}, {0.75f, 0.82f}, {1, 1}}, false, false);
    p.lut0 = p.lut1 = p.lut2 = p.lutMaster;
    p.temp = 15.0f;
    p.vibrance = 20.0f;
    p.grain.amount = 25.0f;
    p.grain.halation = 15.0f;

    std::vector<uint8_t> graded(photo.size());
    const auto median = [](auto&& run) {
        std::vector<double> ms;
        for (int i = 0; i < 9; ++i) {
            const auto start = std::chrono::steady_clock::now();
            run();
            ms.push_back(std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count());
        }
        std::sort(ms.begin(), ms.end());
        return ms[4];
    };
    const double gradeMs = median([&] { tinta::gradeRGBA(photo.data(), graded.data(), width, height, p); });
    const double fastMs = median([&] { tinta::encodePNG(graded.data(), width, height, {tinta::Effort::Fast, 0}); });
    const double smallMs = median([&] { tinta::encodePNG(graded.data(), width, height, {tinta::Effort::Small, 0}); });
    std::printf("%dx%d: grade %.1f ms, preview PNG %.1f ms, full-quality PNG %.1f ms\n",
                width, height, gradeMs, fastMs, smallMs);
    return OK;
}

} // namespace

int main(int argc, char** argv) {
    const std::string_view command = argc > 1 ? argv[1] : "";
    try {
        if (command == "version") {
            std::printf("tinta-core 1.0.0 protocol %d\n", tinta::PROTOCOL_VERSION);
            return OK;
        }
        if (command == "bench") return bench();
        if (command == "grade-rgba") return grade(argc, argv, false);
        if (command == "grade-png") return grade(argc, argv, true);
    } catch (const std::bad_alloc&) {
        std::fputs("tinta-core: not enough memory for this image\n", stderr);
        return NO_MEMORY;
    }
    return usage();
}
