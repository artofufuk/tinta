#pragma once

#include "tinta/curves.hpp"

#include <cstdint>
#include <string>
#include <vector>

namespace tinta {

struct ACVFile {
    std::vector<std::vector<Point2D>> curves; // 5 curves: Master, Ch1, Ch2, Ch3, Ch4
};

// Adobe Photoshop .acv (v1 / v4 big-endian binary) codec
std::vector<uint8_t> encodeACV(const ACVFile& acv);
bool decodeACV(const uint8_t* data, size_t size, ACVFile& out);

// Adobe / DaVinci Resolve 3D LUT (.cube) generator from RGB LUTs
std::string exportCubeLUT3D(const std::string& title,
                            const std::array<float, LUT_SIZE>& lutR,
                            const std::array<float, LUT_SIZE>& lutG,
                            const std::array<float, LUT_SIZE>& lutB,
                            int gridSize = 17);

} // namespace tinta
