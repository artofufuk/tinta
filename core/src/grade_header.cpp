#include "tinta/grade_header.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <unordered_map>
#include <utility>
#include <vector>

namespace tinta {

namespace {
float parseFloat(const std::string& s) {
    const float v = std::strtof(s.c_str(), nullptr);
    return std::isfinite(v) ? v : 0.0f;
}

std::vector<float> parseList(const std::string& s) {
    std::vector<float> values;
    size_t begin = 0;
    while (begin <= s.size() && !s.empty()) {
        const size_t end = std::min(s.find(',', begin), s.size());
        values.push_back(parseFloat(s.substr(begin, end - begin)));
        begin = end + 1;
    }
    return values;
}

std::unordered_map<std::string, std::string> splitPairs(const std::string& header) {
    std::unordered_map<std::string, std::string> pairs;
    size_t begin = 0;
    while (begin < header.size()) {
        const size_t end = std::min(header.find(';', begin), header.size());
        const size_t eq = header.find('=', begin);
        if (eq < end) pairs[header.substr(begin, eq - begin)] = header.substr(eq + 1, end - eq - 1);
        begin = end + 1;
    }
    return pairs;
}
} // namespace

GradeParams parseGradeHeader(const std::string& header) {
    const auto pairs = splitPairs(header);
    const auto number = [&](const char* key, float& target) {
        if (const auto it = pairs.find(key); it != pairs.end()) target = parseFloat(it->second);
    };
    const auto flag = [&](const char* key, bool& target) {
        if (const auto it = pairs.find(key); it != pairs.end()) target = it->second == "1";
    };
    const auto list = [&](const std::string& key, size_t size) {
        const auto it = pairs.find(key);
        auto values = it != pairs.end() ? parseList(it->second) : std::vector<float>{};
        if (values.size() != size) values.clear();
        return values;
    };
    const auto curve = [&](const char* key, std::array<float, LUT_SIZE>& target) {
        target = identityLUT();
        const auto values = list(key, LUT_SIZE);
        for (size_t i = 0; i < values.size(); ++i) target[i] = clampf(values[i], 0.0f, 1.0f);
    };

    GradeParams p;
    if (const auto it = pairs.find("mode"); it != pairs.end()) p.isCMYK = it->second == "CMYK";
    flag("lum", p.luminosityOnly);
    flag("soft", p.softProofCmyk);
    flag("autoTil", p.autoClampTil);
    number("til", p.til);
    number("maxK", p.maxK);
    number("hue", p.hueShift);
    number("temp", p.temp);
    number("tint", p.tint);
    number("vib", p.vibrance);
    number("sat", p.saturation);
    number("scale", p.pixelScale);
    curve("lutM", p.lutMaster);
    curve("lut0", p.lut0);
    curve("lut1", p.lut1);
    curve("lut2", p.lut2);
    curve("lut3", p.lut3);

    if (const auto v = list("bw", 3); !v.empty()) p.blackWhite = {true, v[0], v[1], v[2]};
    if (const auto v = list("split", 5); !v.empty()) p.splitTone = {true, v[0], v[1], v[2], v[3], v[4]};
    if (const auto v = list("wh", 6); !v.empty()) p.wheels = {v[0], v[1], v[2], v[3], v[4], v[5]};
    if (const auto v = list("gr", 5); !v.empty()) {
        p.grain = {v[0], static_cast<int>(clampf(v[1], 1.0f, 3.0f)), v[2] > 0.5f, v[3], v[4]};
    }
    if (const auto v = list("gm", 11); !v.empty()) {
        p.gradientMap = {true, v[0] > 0.5f, v[1], {v[2], v[3], v[4]}, {v[5], v[6], v[7]}, {v[8], v[9], v[10]}};
    }

    SelectiveColorParams& s = p.selective;
    const std::pair<const char*, SelectiveDelta*> ranges[] = {
        {"sel_reds", &s.reds}, {"sel_yellows", &s.yellows}, {"sel_greens", &s.greens},
        {"sel_cyans", &s.cyans}, {"sel_blues", &s.blues}, {"sel_magentas", &s.magentas},
        {"sel_whites", &s.whites}, {"sel_neutrals", &s.neutrals}, {"sel_blacks", &s.blacks}};
    for (const auto& [key, delta] : ranges) {
        if (const auto v = list(key, 4); !v.empty()) {
            *delta = {v[0], v[1], v[2], v[3]};
            s.active = true;
        }
    }
    return p;
}

} // namespace tinta
