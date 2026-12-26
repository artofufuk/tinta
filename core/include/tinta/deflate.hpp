#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

namespace tinta {

enum class Effort {
    Fast,  // previews: one match candidate per position
    Small, // finished files: longer match search with lazy matching
};

// Appends a raw DEFLATE stream (RFC 1951) for `size` bytes to `out`. With `last` false the
// stream ends on a byte boundary and more blocks may follow, which lets the parts of one
// stream be compressed on separate threads and joined.
void deflateAppend(std::vector<uint8_t>& out, const uint8_t* data, size_t size, Effort effort, bool last);

// Adler-32 (RFC 1950) of one buffer, and of two buffers joined
uint32_t adler32(const uint8_t* data, size_t size);
uint32_t adler32Combine(uint32_t first, uint32_t second, size_t secondSize);

// CRC-32 (ISO 3309) as used by PNG. Pass the previous result to continue a run.
uint32_t crc32(const uint8_t* data, size_t size, uint32_t crc = 0);

} // namespace tinta
