#include "tinta/acv_codec.hpp"
#include "tinta/color_spaces.hpp"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <sstream>

namespace tinta {

namespace {
inline void pushBE16(std::vector<uint8_t>& buf, int16_t val) {
    buf.push_back(static_cast<uint8_t>((val >> 8) & 0xff));
    buf.push_back(static_cast<uint8_t>(val & 0xff));
}

inline int16_t readBE16(const uint8_t* p) {
    return static_cast<int16_t>((static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]));
}
} // namespace

std::vector<uint8_t> encodeACV(const ACVFile& acv) {
    std::vector<uint8_t> buf;
    const size_t count = acv.curves.size();
    buf.reserve(4 + count * 18);

    pushBE16(buf, 4); // Photoshop ACV version 4
    pushBE16(buf, static_cast<int16_t>(count));

    for (const auto& curve : acv.curves) {
        pushBE16(buf, static_cast<int16_t>(curve.size()));
        for (const auto& pt : curve) {
            int16_t outY = static_cast<int16_t>(std::round(clampf(pt.y, 0.0f, 1.0f) * 255.0f));
            int16_t inX  = static_cast<int16_t>(std::round(clampf(pt.x, 0.0f, 1.0f) * 255.0f));
            pushBE16(buf, outY);
            pushBE16(buf, inX);
        }
    }
    return buf;
}

bool decodeACV(const uint8_t* data, size_t size, ACVFile& out) {
    if (!data || size < 6) return false;
    int16_t version = readBE16(data);
    if (version != 4 && version != 1) return false;
    int16_t curveCount = readBE16(data + 2);
    if (curveCount <= 0 || curveCount > 16) return false;

    size_t offset = 4;
    out.curves.clear();
    out.curves.reserve(static_cast<size_t>(curveCount));

    for (int c = 0; c < curveCount; ++c) {
        if (offset + 2 > size) return false;
        int16_t ptCount = readBE16(data + offset);
        offset += 2;
        if (ptCount < 0 || offset + static_cast<size_t>(ptCount) * 4 > size) return false;

        std::vector<Point2D> pts;
        pts.reserve(static_cast<size_t>(ptCount));
        for (int p = 0; p < ptCount; ++p) {
            int16_t outY = readBE16(data + offset);
            int16_t inX  = readBE16(data + offset + 2);
            offset += 4;
            pts.push_back({clampf(inX / 255.0f, 0.0f, 1.0f), clampf(outY / 255.0f, 0.0f, 1.0f)});
        }
        std::stable_sort(pts.begin(), pts.end(), [](const Point2D& a, const Point2D& b) { return a.x < b.x; });
        if (pts.size() < 2) pts = {{0.0f, 0.0f}, {1.0f, 1.0f}};
        out.curves.push_back(std::move(pts));
    }
    return true;
}

std::string exportCubeLUT3D(const std::string& title,
                            const std::array<float, LUT_SIZE>& lutR,
                            const std::array<float, LUT_SIZE>& lutG,
                            const std::array<float, LUT_SIZE>& lutB,
                            int gridSize) {
    gridSize = std::max(2, std::min(65, gridSize));
    std::ostringstream oss;
    oss << "TITLE \"" << title << "\"\n";
    oss << "LUT_3D_SIZE " << gridSize << "\n";
    oss << "DOMAIN_MIN 0.0 0.0 0.0\n";
    oss << "DOMAIN_MAX 1.0 1.0 1.0\n\n";
    oss << std::fixed << std::setprecision(6);

    auto sample = [](const std::array<float, LUT_SIZE>& lut, float x) {
        float pos = clampf(x, 0.0f, 1.0f) * static_cast<float>(LUT_SIZE - 1);
        int i0 = static_cast<int>(pos);
        int i1 = std::min(LUT_SIZE - 1, i0 + 1);
        float f = pos - static_cast<float>(i0);
        return lut[i0] * (1.0f - f) + lut[i1] * f;
    };

    // Standard .cube order: Red fastest, then Green, then Blue
    for (int b = 0; b < gridSize; ++b) {
        float bf = static_cast<float>(b) / static_cast<float>(gridSize - 1);
        float bo = sample(lutB, bf);
        for (int g = 0; g < gridSize; ++g) {
            float gf = static_cast<float>(g) / static_cast<float>(gridSize - 1);
            float go = sample(lutG, gf);
            for (int r = 0; r < gridSize; ++r) {
                float rf = static_cast<float>(r) / static_cast<float>(gridSize - 1);
                float ro = sample(lutR, rf);
                oss << ro << ' ' << go << ' ' << bo << '\n';
            }
        }
    }
    return oss.str();
}

} // namespace tinta
