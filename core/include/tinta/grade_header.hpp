#pragma once

#include "tinta/pixel_pipeline.hpp"

#include <string>

namespace tinta {

// Version of the header line and commands shared with client/js/raster-engine.js. The panel
// falls back to JavaScript when the binary it finds speaks another version.
constexpr int PROTOCOL_VERSION = 2;

// Reads the "key=value;key=value" line that comes before the pixels. Unknown keys are ignored
// and missing ones keep the defaults of GradeParams, with identity curves.
GradeParams parseGradeHeader(const std::string& header);

} // namespace tinta
