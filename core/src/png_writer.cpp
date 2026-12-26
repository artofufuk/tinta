#include "tinta/png_writer.hpp"
#include "tinta/parallel.hpp"

#include <algorithm>
#include <cstdlib>
#include <cstring>

namespace tinta {

namespace {
constexpr size_t MIN_BYTES_PER_PART = 256 * 1024;

enum Filter : uint8_t { NONE, SUB, UP, AVERAGE, PAETH, FILTER_COUNT };

void putBE32(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>(v >> 24));
    out.push_back(static_cast<uint8_t>(v >> 16));
    out.push_back(static_cast<uint8_t>(v >> 8));
    out.push_back(static_cast<uint8_t>(v));
}

// Turns bytes [start + 4, end) into a chunk whose length and type were reserved at `start`
void beginChunk(std::vector<uint8_t>& out, const char type[5]) {
    putBE32(out, 0);
    for (int i = 0; i < 4; ++i) out.push_back(static_cast<uint8_t>(type[i]));
}

void endChunk(std::vector<uint8_t>& out, size_t start) {
    const uint32_t length = static_cast<uint32_t>(out.size() - start - 8);
    for (int i = 0; i < 4; ++i) out[start + static_cast<size_t>(i)] = static_cast<uint8_t>(length >> (24 - 8 * i));
    putBE32(out, crc32(out.data() + start + 4, out.size() - start - 4));
}

bool isOpaque(const uint8_t* rgba, size_t pixels) {
    for (size_t i = 0; i < pixels;) {
        const size_t end = std::min(pixels, i + 4096);
        uint8_t all = 255;
        for (; i < end; ++i) all &= rgba[i * 4 + 3];
        if (all != 255) return false;
    }
    return true;
}

void copyRow(uint8_t* dst, const uint8_t* rgba, int width, int channels) {
    if (channels == 4) {
        std::memcpy(dst, rgba, static_cast<size_t>(width) * 4);
        return;
    }
    for (int x = 0; x < width; ++x, dst += 3, rgba += 4) {
        dst[0] = rgba[0];
        dst[1] = rgba[1];
        dst[2] = rgba[2];
    }
}

inline uint8_t paeth(int a, int b, int c) {
    const int pa = std::abs(b - c), pb = std::abs(a - c), pc = std::abs(a + b - 2 * c);
    const int bc = pb <= pc ? b : c;
    return static_cast<uint8_t>(((pa <= pb) & (pa <= pc)) ? a : bc);
}

// `row` and `above` have `bpp` zero bytes in front of them
void filterRow(Filter filter, uint8_t* out, const uint8_t* row, const uint8_t* above, int size, int bpp) {
    switch (filter) {
    case SUB:
        for (int i = 0; i < size; ++i) out[i] = static_cast<uint8_t>(row[i] - row[i - bpp]);
        break;
    case UP:
        for (int i = 0; i < size; ++i) out[i] = static_cast<uint8_t>(row[i] - above[i]);
        break;
    case AVERAGE:
        for (int i = 0; i < size; ++i) out[i] = static_cast<uint8_t>(row[i] - ((row[i - bpp] + above[i]) >> 1));
        break;
    case PAETH:
        for (int i = 0; i < size; ++i) out[i] = static_cast<uint8_t>(row[i] - paeth(row[i - bpp], above[i], above[i - bpp]));
        break;
    default:
        std::memcpy(out, row, static_cast<size_t>(size));
    }
}

uint32_t absoluteSum(const uint8_t* data, int size) {
    uint32_t sum = 0;
    for (int i = 0; i < size; ++i) sum += static_cast<uint32_t>(std::abs(static_cast<int8_t>(data[i])));
    return sum;
}

struct Part {
    std::vector<uint8_t> chunk; // one finished IDAT chunk
    uint32_t adler = 1;
    size_t rawSize = 0;
};

// Filters and compresses rows [begin, end). The smallest sum of absolute differences picks the
// filter of each row, the heuristic the PNG specification recommends.
void encodeRows(Part& part, const uint8_t* rgba, int width, int begin, int end, int height,
                int channels, Effort effort) {
    const int rowSize = width * channels;
    const size_t stride = static_cast<size_t>(rowSize) + 1;
    std::vector<uint8_t> raw(stride * static_cast<size_t>(end - begin));
    std::vector<uint8_t> rowBuffer(static_cast<size_t>(rowSize + channels), 0), aboveBuffer(rowBuffer);
    std::vector<uint8_t> candidate(static_cast<size_t>(rowSize));
    uint8_t* row = rowBuffer.data() + channels;
    uint8_t* above = aboveBuffer.data() + channels;
    const auto source = [&](int y) { return rgba + static_cast<size_t>(y) * static_cast<size_t>(width) * 4; };
    if (begin > 0) copyRow(above, source(begin - 1), width, channels);

    const int filters = effort == Effort::Fast ? AVERAGE : FILTER_COUNT; // fast: none, sub, up
    for (int y = begin; y < end; ++y) {
        copyRow(row, source(y), width, channels);
        uint8_t* out = raw.data() + stride * static_cast<size_t>(y - begin);
        uint32_t best = absoluteSum(row, rowSize);
        out[0] = NONE;
        std::memcpy(out + 1, row, static_cast<size_t>(rowSize));
        for (int f = SUB; f < filters && best > 0; ++f) {
            filterRow(static_cast<Filter>(f), candidate.data(), row, above, rowSize, channels);
            const uint32_t sum = absoluteSum(candidate.data(), rowSize);
            if (sum < best) {
                best = sum;
                out[0] = static_cast<uint8_t>(f);
                std::memcpy(out + 1, candidate.data(), static_cast<size_t>(rowSize));
            }
        }
        std::swap(row, above);
    }

    part.rawSize = raw.size();
    part.adler = adler32(raw.data(), raw.size());
    part.chunk.reserve(raw.size() / 2);
    beginChunk(part.chunk, "IDAT");
    if (begin == 0) {
        part.chunk.push_back(0x78); // zlib header: deflate, 32 KB window
        part.chunk.push_back(0x9c);
    }
    deflateAppend(part.chunk, raw.data(), raw.size(), effort, end == height);
}
} // namespace

std::vector<uint8_t> encodePNG(const uint8_t* rgba, int width, int height, const PngOptions& options) {
    if (!rgba || width <= 0 || height <= 0 || width > (1 << 28)) return {};
    const size_t pixels = static_cast<size_t>(width) * static_cast<size_t>(height);
    const int channels = isOpaque(rgba, pixels) ? 3 : 4;
    // A chunk length has 31 bits, so very large images need more parts than there are threads
    const size_t rawSize = (static_cast<size_t>(width) * static_cast<size_t>(channels) + 1) * static_cast<size_t>(height);
    const size_t wanted = std::max(rawSize / (size_t{1} << 30) + 1,
                                   std::min<size_t>(static_cast<size_t>(workerCount()), rawSize / MIN_BYTES_PER_PART + 1));
    const int partCount = static_cast<int>(std::min<size_t>(wanted, static_cast<size_t>(height)));

    std::vector<Part> parts(static_cast<size_t>(partCount));
    parallelRanges(height, partCount, [&](int part, int begin, int end) {
        encodeRows(parts[static_cast<size_t>(part)], rgba, width, begin, end, height, channels, options.effort);
    });

    uint32_t adler = 1;
    size_t compressedSize = 0;
    for (const Part& part : parts) {
        adler = adler32Combine(adler, part.adler, part.rawSize);
        compressedSize += part.chunk.size() + 4;
    }
    putBE32(parts.back().chunk, adler);

    std::vector<uint8_t> png = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
    png.reserve(compressedSize + 100);
    size_t start = png.size();
    beginChunk(png, "IHDR");
    putBE32(png, static_cast<uint32_t>(width));
    putBE32(png, static_cast<uint32_t>(height));
    const uint8_t format[5] = {8, static_cast<uint8_t>(channels == 3 ? 2 : 6), 0, 0, 0};
    png.insert(png.end(), format, format + 5);
    endChunk(png, start);

    if (options.pixelsPerMeter > 0) {
        start = png.size();
        beginChunk(png, "pHYs");
        putBE32(png, options.pixelsPerMeter);
        putBE32(png, options.pixelsPerMeter);
        png.push_back(1); // unit: meter
        endChunk(png, start);
    }
    for (Part& part : parts) {
        endChunk(part.chunk, 0);
        png.insert(png.end(), part.chunk.begin(), part.chunk.end());
        part.chunk = {};
    }
    start = png.size();
    beginChunk(png, "IEND");
    endChunk(png, start);
    return png;
}

} // namespace tinta
