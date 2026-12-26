#pragma once

#include "tinta/color_spaces.hpp"

#include <cstdint>
#include <vector>

namespace tinta {

struct PrintProfile {
    const char* id;
    float til;
    float maxK;
};

struct PreflightSummary {
    float peakInk = 0.0f;
    int overTilCount = 0;
    int richBlackSmallTextCount = 0;
    int hairlineCount = 0;
};

// Standard offset / newsprint press profiles
PrintProfile getPrintProfile(const char* profileId);

// Effective PPI for a placed image given natural pixel size & artboard size in points (1 in = 72 pt)
int computeEffectivePPI(int natW, int natH, float widthPt, float heightPt);

// Analyze a batch of CMYK swatches against a print profile
PreflightSummary analyzeCMYKPreflight(const std::vector<CMYK>& colors, float tilLimit);

// Extract K dominant colors from an RGBA image via deterministic quantization (for swatch harvesting)
std::vector<RGB> extractDominantPalette(const uint8_t* src, int width, int height, int maxColors = 8);

} // namespace tinta
