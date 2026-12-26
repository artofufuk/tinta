#include "tinta/acv_codec.hpp"
#include "tinta/color_spaces.hpp"
#include "tinta/curves.hpp"
#include "tinta/pixel_pipeline.hpp"
#include "tinta/preflight.hpp"

#include <chrono>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace {

// Minimal key=value parser for fast CLI invocation from CEP Node bridge
std::vector<float> parseCSVFloats(const std::string& s) {
    std::vector<float> out;
    std::stringstream ss(s);
    std::string tok;
    while (std::getline(ss, tok, ',')) {
        if (!tok.empty()) out.push_back(std::strtof(tok.c_str(), nullptr));
    }
    return out;
}

void fillLUT(const std::string& csv, std::array<float, tinta::LUT_SIZE>& dst) {
    auto vals = parseCSVFloats(csv);
    for (int i = 0; i < tinta::LUT_SIZE; ++i) {
        if (i < static_cast<int>(vals.size())) dst[i] = vals[i];
        else dst[i] = static_cast<float>(i) / static_cast<float>(tinta::LUT_SIZE - 1);
    }
}

void parseSelDelta(const std::string& csv, tinta::SelectiveDelta& d) {
    auto v = parseCSVFloats(csv);
    if (v.size() >= 4) { d.c = v[0]; d.m = v[1]; d.y = v[2]; d.k = v[3]; }
}

tinta::GradeParams parseParamsHeader(const std::string& header) {
    tinta::GradeParams p{};
    for (int i = 0; i < tinta::LUT_SIZE; ++i) {
        float lin = static_cast<float>(i) / static_cast<float>(tinta::LUT_SIZE - 1);
        p.lutMaster[i] = p.lut0[i] = p.lut1[i] = p.lut2[i] = p.lut3[i] = lin;
    }

    std::stringstream ss(header);
    std::string line;
    while (std::getline(ss, line, ';')) {
        auto eq = line.find('=');
        if (eq == std::string::npos) continue;
        std::string k = line.substr(0, eq);
        std::string v = line.substr(eq + 1);
        if (k == "mode") p.isCMYK = (v == "CMYK");
        else if (k == "lum") p.luminosityOnly = (v == "1");
        else if (k == "bw") p.bwEnabled = (v == "1");
        else if (k == "soft") p.softProofCmyk = (v == "1");
        else if (k == "autoTil") p.autoClampTil = (v == "1");
        else if (k == "til") p.til = std::strtof(v.c_str(), nullptr);
        else if (k == "hue") p.hueShift = std::strtof(v.c_str(), nullptr);
        else if (k == "temp") p.temp = std::strtof(v.c_str(), nullptr);
        else if (k == "tint") p.tint = std::strtof(v.c_str(), nullptr);
        else if (k == "vib") p.vibrance = std::strtof(v.c_str(), nullptr);
        else if (k == "sat") p.saturation = std::strtof(v.c_str(), nullptr);
        else if (k == "lutM") fillLUT(v, p.lutMaster);
        else if (k == "lut0") fillLUT(v, p.lut0);
        else if (k == "lut1") fillLUT(v, p.lut1);
        else if (k == "lut2") fillLUT(v, p.lut2);
        else if (k == "lut3") fillLUT(v, p.lut3);
        else if (k == "wh") {
            auto f = parseCSVFloats(v);
            if (f.size() >= 6) {
                p.wheels.liftX = f[0]; p.wheels.liftY = f[1];
                p.wheels.gammaX = f[2]; p.wheels.gammaY = f[3];
                p.wheels.gainX = f[4]; p.wheels.gainY = f[5];
            }
        } else if (k == "gr") {
            auto f = parseCSVFloats(v);
            if (f.size() >= 5) {
                p.grain.amount = f[0]; p.grain.size = static_cast<int>(f[1]);
                p.grain.mono = f[2] > 0.5f; p.grain.vignette = f[3]; p.grain.halation = f[4];
            }
        } else if (k == "gm") {
            auto f = parseCSVFloats(v);
            if (f.size() >= 12) {
                p.gradientMap.enabled = f[0] > 0.5f;
                p.gradientMap.reverse = f[1] > 0.5f;
                p.gradientMap.mix = f[2];
                p.gradientMap.c0 = {f[3], f[4], f[5]};
                p.gradientMap.c1 = {f[6], f[7], f[8]};
                p.gradientMap.c2 = {f[9], f[10], f[11]};
            }
        } else if (k == "selOn") p.selective.active = (v == "1");
        else if (k == "sel_reds") parseSelDelta(v, p.selective.reds);
        else if (k == "sel_yellows") parseSelDelta(v, p.selective.yellows);
        else if (k == "sel_greens") parseSelDelta(v, p.selective.greens);
        else if (k == "sel_cyans") parseSelDelta(v, p.selective.cyans);
        else if (k == "sel_blues") parseSelDelta(v, p.selective.blues);
        else if (k == "sel_magentas") parseSelDelta(v, p.selective.magentas);
        else if (k == "sel_whites") parseSelDelta(v, p.selective.whites);
        else if (k == "sel_neutrals") parseSelDelta(v, p.selective.neutrals);
        else if (k == "sel_blacks") parseSelDelta(v, p.selective.blacks);
    }
    return p;
}

} // namespace

int main(int argc, char** argv) {
    if (argc < 2) {
        std::cerr << "Usage: tinta-core <version|bench|grade-rgba>\n";
        return 1;
    }
    std::string cmd = argv[1];

    if (cmd == "version") {
        std::cout << "tinta-core 1.0.0 (C++20)\n";
        return 0;
    }

    if (cmd == "bench") {
        const int w = 1200, h = 900;
        std::vector<uint8_t> src(static_cast<size_t>(w) * h * 4, 128);
        std::vector<uint8_t> dst(src.size());
        for (size_t i = 0; i < src.size(); i += 4) {
            src[i] = static_cast<uint8_t>(i & 255);
            src[i + 1] = static_cast<uint8_t>((i >> 2) & 255);
            src[i + 2] = static_cast<uint8_t>((i >> 4) & 255);
            src[i + 3] = 255;
        }
        tinta::GradeParams p{};
        p.lutMaster = tinta::buildLUT({{0, 0}, {0.25f, 0.18f}, {0.75f, 0.82f}, {1, 1}}, false, false);
        p.lut0 = p.lut1 = p.lut2 = p.lutMaster;
        p.temp = 15.0f; p.vibrance = 20.0f; p.grain.amount = 25.0f; p.grain.halation = 15.0f;

        auto t0 = std::chrono::steady_clock::now();
        tinta::gradeRGBA(src.data(), dst.data(), w, h, p);
        auto t1 = std::chrono::steady_clock::now();
        double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
        std::cout << "Graded " << w << "x" << h << " (" << (w * h) << " px) in " << ms << " ms\n";
        return 0;
    }

    if (cmd == "grade-rgba" && argc >= 4) {
        int w = std::atoi(argv[2]);
        int h = std::atoi(argv[3]);
        if (w <= 0 || h <= 0) return 2;

        // First line of stdin is compact key=val;... params, followed by raw RGBA bytes
        std::string header;
        if (!std::getline(std::cin, header)) return 3;
        tinta::GradeParams params = parseParamsHeader(header);

        const size_t byteLen = static_cast<size_t>(w) * static_cast<size_t>(h) * 4;
        std::vector<uint8_t> src(byteLen);
        std::vector<uint8_t> dst(byteLen);
        std::cin.read(reinterpret_cast<char*>(src.data()), static_cast<std::streamsize>(byteLen));
        if (static_cast<size_t>(std::cin.gcount()) != byteLen) return 4;

        tinta::gradeRGBA(src.data(), dst.data(), w, h, params);
        std::cout.write(reinterpret_cast<const char*>(dst.data()), static_cast<std::streamsize>(byteLen));
        return 0;
    }

    return 1;
}
