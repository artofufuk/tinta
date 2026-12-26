#pragma once

#include "tinta/deflate.hpp"

#include <cstdint>
#include <vector>

namespace tinta {

struct PngOptions {
    Effort effort = Effort::Small;
    uint32_t pixelsPerMeter = 0; // written as a pHYs chunk when above zero
};

// Encodes 8-bit RGBA pixels as a PNG file, on several threads. Pixels that are all opaque
// are written without an alpha channel. The result is empty when the size is not usable.
std::vector<uint8_t> encodePNG(const uint8_t* rgba, int width, int height, const PngOptions& options);

} // namespace tinta
