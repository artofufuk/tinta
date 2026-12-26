#include "tinta/preflight.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <unordered_map>

namespace tinta {

PrintProfile getPrintProfile(const char* profileId) {
    if (!profileId) return {"none", 400.0f, 100.0f};
    if (std::strcmp(profileId, "fogra39") == 0)    return {"fogra39", 300.0f, 100.0f};
    if (std::strcmp(profileId, "swop2") == 0)      return {"swop2", 300.0f, 100.0f};
    if (std::strcmp(profileId, "fogra29") == 0)    return {"fogra29", 260.0f, 95.0f};
    if (std::strcmp(profileId, "newsprint") == 0)  return {"newsprint", 240.0f, 90.0f};
    if (std::strcmp(profileId, "japanColor") == 0) return {"japanColor", 350.0f, 100.0f};
    return {"none", 400.0f, 100.0f};
}

int computeEffectivePPI(int natW, int natH, float widthPt, float heightPt) {
    float wIn = std::fabs(widthPt) / 72.0f;
    float hIn = std::fabs(heightPt) / 72.0f;
    if (wIn < 0.01f || hIn < 0.01f || natW <= 0 || natH <= 0) return 0;
    float ppiX = static_cast<float>(natW) / wIn;
    float ppiY = static_cast<float>(natH) / hIn;
    return static_cast<int>(std::round(std::min(ppiX, ppiY)));
}

PreflightSummary analyzeCMYKPreflight(const std::vector<CMYK>& colors, float tilLimit) {
    PreflightSummary s{};
    for (const auto& c : colors) {
        float ink = c.c + c.m + c.y + c.k;
        if (ink > s.peakInk) s.peakInk = ink;
        if (tilLimit < 400.0f && ink > tilLimit + 0.5f) s.overTilCount++;
    }
    return s;
}

std::vector<RGB> extractDominantPalette(const uint8_t* src, int width, int height, int maxColors) {
    std::vector<RGB> out;
    if (!src || width <= 0 || height <= 0 || maxColors <= 0) return out;

    struct Bucket {
        uint32_t key = 0;
        uint64_t count = 0;
        double sumR = 0, sumG = 0, sumB = 0;
    };
    std::unordered_map<uint32_t, Bucket> buckets;

    const size_t totalPx = static_cast<size_t>(width) * static_cast<size_t>(height);
    const size_t stride = std::max<size_t>(1, totalPx / 25000);

    for (size_t idx = 0; idx < totalPx; idx += stride) {
        const size_t off = idx * 4;
        if (src[off + 3] < 128) continue;
        uint8_t r = src[off], g = src[off + 1], b = src[off + 2];
        // 4-bit per channel spatial quantization (12-bit key)
        uint32_t key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        auto& bk = buckets[key];
        bk.key = key;
        bk.count++;
        bk.sumR += r; bk.sumG += g; bk.sumB += b;
    }

    std::vector<Bucket> sorted;
    sorted.reserve(buckets.size());
    for (const auto& kv : buckets) sorted.push_back(kv.second);
    std::sort(sorted.begin(), sorted.end(), [](const Bucket& a, const Bucket& b) {
        return a.count != b.count ? a.count > b.count : a.key < b.key; // map order differs between platforms
    });

    for (const auto& bk : sorted) {
        if (static_cast<int>(out.size()) >= maxColors) break;
        RGB candidate{
            static_cast<float>(bk.sumR / (bk.count * 255.0)),
            static_cast<float>(bk.sumG / (bk.count * 255.0)),
            static_cast<float>(bk.sumB / (bk.count * 255.0))
        };
        Lab candLab = rgbToLab(candidate);
        // Filter near-duplicate swatches using CIEDE2000 perceptual threshold
        bool distinct = true;
        for (const auto& existing : out) {
            if (deltaE2000(candLab, rgbToLab(existing)) < 12.0f) {
                distinct = false;
                break;
            }
        }
        if (distinct) out.push_back(candidate);
    }
    return out;
}

} // namespace tinta
