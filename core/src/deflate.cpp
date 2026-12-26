#include "tinta/deflate.hpp"

#include <algorithm>
#include <array>
#include <cstring>

namespace tinta {

namespace {
constexpr int WINDOW = 32768;
constexpr int MIN_MATCH = 4; // three-byte matches rarely pay for themselves on filtered pixels
constexpr int MAX_MATCH = 258;
constexpr int HASH_BITS = 15;
constexpr size_t BLOCK_TOKENS = 65536;
constexpr int END_OF_BLOCK = 256;
constexpr int LITERAL_CODES = 286;
constexpr int DISTANCE_CODES = 30;

struct CodeRange {
    uint16_t base;
    uint8_t extraBits;
};

constexpr std::array<CodeRange, 29> LENGTH_RANGES = {{
    {3, 0}, {4, 0}, {5, 0}, {6, 0}, {7, 0}, {8, 0}, {9, 0}, {10, 0}, {11, 1}, {13, 1},
    {15, 1}, {17, 1}, {19, 2}, {23, 2}, {27, 2}, {31, 2}, {35, 3}, {43, 3}, {51, 3}, {59, 3},
    {67, 4}, {83, 4}, {99, 4}, {115, 4}, {131, 5}, {163, 5}, {195, 5}, {227, 5}, {258, 0}}};

constexpr std::array<CodeRange, 30> DISTANCE_RANGES = {{
    {1, 0}, {2, 0}, {3, 0}, {4, 0}, {5, 1}, {7, 1}, {9, 2}, {13, 2}, {17, 3}, {25, 3},
    {33, 4}, {49, 4}, {65, 5}, {97, 5}, {129, 6}, {193, 6}, {257, 7}, {385, 7}, {513, 8}, {769, 8},
    {1025, 9}, {1537, 9}, {2049, 10}, {3073, 10}, {4097, 11}, {6145, 11}, {8193, 12}, {12289, 12},
    {16385, 13}, {24577, 13}}};

struct CodeTables {
    std::array<uint8_t, MAX_MATCH + 1> length{};
    std::array<uint8_t, 512> distance{}; // distances up to 256, then in steps of 128

    CodeTables() {
        for (size_t code = 0; code < LENGTH_RANGES.size(); ++code) {
            const int end = code + 1 < LENGTH_RANGES.size() ? LENGTH_RANGES[code + 1].base : MAX_MATCH + 1;
            for (int n = LENGTH_RANGES[code].base; n < end; ++n) length[n] = static_cast<uint8_t>(code);
        }
        for (size_t code = 0; code < DISTANCE_RANGES.size(); ++code) {
            const int begin = DISTANCE_RANGES[code].base - 1;
            const int end = begin + (1 << DISTANCE_RANGES[code].extraBits);
            for (int d = begin; d < end; d += d < 256 ? 1 : 128) {
                distance[d < 256 ? d : 256 + (d >> 7)] = static_cast<uint8_t>(code);
            }
        }
    }

    int distanceCode(int d) const {
        --d;
        return distance[d < 256 ? d : 256 + (d >> 7)];
    }
};

const CodeTables CODES;

// Appends bits to a byte vector. reserve() makes room first, so that put() is only a few
// instructions; it is called for every symbol of the output.
class BitWriter {
public:
    explicit BitWriter(std::vector<uint8_t>& out) : out_(out), size_(out.size()) {}
    ~BitWriter() { out_.resize(size_); }
    BitWriter(const BitWriter&) = delete;
    BitWriter& operator=(const BitWriter&) = delete;

    void reserve(uint64_t bitCount) {
        const size_t needed = size_ + static_cast<size_t>(bitCount / 8) + 16;
        if (needed > out_.size()) out_.resize(std::max(needed, out_.size() + out_.size() / 2));
    }

    void put(uint32_t bits, int count) {
        buffer_ |= static_cast<uint64_t>(bits) << used_;
        used_ += count;
        if (used_ < 32) return;
        uint8_t* p = out_.data() + size_;
        p[0] = static_cast<uint8_t>(buffer_);
        p[1] = static_cast<uint8_t>(buffer_ >> 8);
        p[2] = static_cast<uint8_t>(buffer_ >> 16);
        p[3] = static_cast<uint8_t>(buffer_ >> 24);
        size_ += 4;
        buffer_ >>= 32;
        used_ -= 32;
    }

    void alignToByte() {
        reserve(64);
        for (; used_ > 0; used_ -= 8, buffer_ >>= 8) out_[size_++] = static_cast<uint8_t>(buffer_);
        buffer_ = 0;
        used_ = 0;
    }

    void append(const uint8_t* data, size_t size) {
        if (size == 0) return;
        reserve(static_cast<uint64_t>(size) * 8);
        std::memcpy(out_.data() + size_, data, size);
        size_ += size;
    }

private:
    std::vector<uint8_t>& out_;
    size_t size_;
    uint64_t buffer_ = 0;
    int used_ = 0;
};

struct Code {
    uint16_t bits = 0; // already reversed, ready for the bit writer
    uint8_t length = 0;
};

uint16_t reverseBits(uint16_t v, int count) {
    uint16_t r = 0;
    for (int i = 0; i < count; ++i, v >>= 1) r = static_cast<uint16_t>((r << 1) | (v & 1));
    return r;
}

// Canonical Huffman codes no longer than maxLength for the given symbol counts
void buildCodes(const uint32_t* counts, int symbols, int maxLength, Code* codes) {
    struct Node {
        uint64_t count;
        int left, right;
    };
    std::vector<std::pair<uint32_t, int>> used;
    for (int s = 0; s < symbols; ++s) {
        codes[s] = {};
        if (counts[s]) used.push_back({counts[s], s});
    }
    if (used.empty()) return;
    if (used.size() == 1) {
        codes[used[0].second].length = 1;
        return;
    }
    std::sort(used.begin(), used.end());

    // Two-queue construction: leaves come sorted, merged nodes are produced in order
    const int leaves = static_cast<int>(used.size());
    std::vector<Node> nodes;
    nodes.reserve(static_cast<size_t>(leaves) * 2);
    for (const auto& u : used) nodes.push_back({u.first, -1, -1});
    int leaf = 0, merged = leaves;
    const auto takeSmallest = [&]() {
        if (leaf < leaves && (merged >= static_cast<int>(nodes.size()) || nodes[leaf].count <= nodes[merged].count)) return leaf++;
        return merged++;
    };
    for (int i = 0; i < leaves - 1; ++i) {
        const int a = takeSmallest();
        const int b = takeSmallest();
        nodes.push_back({nodes[a].count + nodes[b].count, a, b});
    }

    std::vector<int> depth(nodes.size(), 0);
    std::vector<int> perLength(static_cast<size_t>(maxLength) + 1, 0);
    for (int n = static_cast<int>(nodes.size()) - 1; n >= leaves; --n) {
        depth[nodes[n].left] = depth[nodes[n].right] = depth[n] + 1;
    }
    for (int n = 0; n < leaves; ++n) ++perLength[std::min(depth[n], maxLength)];

    // Clamping long codes oversubscribes the code space; lengthen shorter codes until it fits
    uint64_t space = 0;
    for (int len = 1; len <= maxLength; ++len) space += static_cast<uint64_t>(perLength[len]) << (maxLength - len);
    while (space > (1ull << maxLength)) {
        int len = maxLength - 1;
        while (perLength[len] == 0) --len;
        --perLength[len];
        perLength[len + 1] += 2;
        --perLength[maxLength];
        --space;
    }

    // Rarest symbols take the longest codes
    int next = 0;
    for (int len = maxLength; len >= 1; --len) {
        for (int i = 0; i < perLength[len]; ++i) codes[used[next++].second].length = static_cast<uint8_t>(len);
    }
    uint32_t code = 0;
    std::array<uint32_t, 16> first{};
    for (int len = 1; len <= maxLength; ++len) {
        code = (code + (len > 1 ? static_cast<uint32_t>(perLength[len - 1]) : 0u)) << 1;
        first[len] = code;
    }
    for (int s = 0; s < symbols; ++s) {
        const int len = codes[s].length;
        if (len) codes[s].bits = reverseBits(static_cast<uint16_t>(first[len]++), len);
    }
}

// A literal has distance 0
struct Token {
    uint16_t value; // byte or match length
    uint16_t distance;
};

void writeStored(BitWriter& bits, const uint8_t* data, size_t size, bool last) {
    do {
        const size_t n = std::min<size_t>(size, 65535);
        bits.reserve(64);
        bits.put(last && n == size ? 1 : 0, 1);
        bits.put(0, 2);
        bits.alignToByte();
        bits.put(static_cast<uint32_t>(n) | (~static_cast<uint32_t>(n) << 16), 32);
        bits.alignToByte();
        bits.append(data, n);
        data += n;
        size -= n;
    } while (size > 0);
}

void writeBlock(BitWriter& bits, const std::vector<Token>& tokens, const uint8_t* data, size_t size, bool last) {
    std::array<uint32_t, LITERAL_CODES> literalCounts{};
    std::array<uint32_t, DISTANCE_CODES> distanceCounts{};
    literalCounts[END_OF_BLOCK] = 1;
    for (const Token& t : tokens) {
        if (t.distance) {
            ++literalCounts[257 + CODES.length[t.value]];
            ++distanceCounts[CODES.distanceCode(t.distance)];
        } else {
            ++literalCounts[t.value];
        }
    }
    std::array<Code, LITERAL_CODES> literals;
    std::array<Code, DISTANCE_CODES> distances;
    buildCodes(literalCounts.data(), LITERAL_CODES, 15, literals.data());
    buildCodes(distanceCounts.data(), DISTANCE_CODES, 15, distances.data());

    int literalUsed = LITERAL_CODES, distanceUsed = DISTANCE_CODES;
    while (literalUsed > 257 && literals[literalUsed - 1].length == 0) --literalUsed;
    while (distanceUsed > 1 && distances[distanceUsed - 1].length == 0) --distanceUsed;

    // Code lengths, run-length coded with symbols 16 (repeat), 17 and 18 (zeros)
    std::vector<uint8_t> lengths;
    for (int i = 0; i < literalUsed; ++i) lengths.push_back(literals[i].length);
    for (int i = 0; i < distanceUsed; ++i) lengths.push_back(distances[i].length);
    struct Run {
        uint8_t symbol, extra, extraBits;
    };
    std::vector<Run> runs;
    std::array<uint32_t, 19> runCounts{};
    const auto addRun = [&](int symbol, int extra, int extraBits) {
        runs.push_back({static_cast<uint8_t>(symbol), static_cast<uint8_t>(extra), static_cast<uint8_t>(extraBits)});
        ++runCounts[symbol];
    };
    for (size_t i = 0; i < lengths.size();) {
        size_t end = i + 1;
        while (end < lengths.size() && lengths[end] == lengths[i]) ++end;
        size_t n = end - i;
        if (lengths[i] == 0) {
            while (n >= 3) {
                const size_t take = std::min<size_t>(n, 138);
                if (take <= 10) addRun(17, static_cast<int>(take - 3), 3);
                else addRun(18, static_cast<int>(take - 11), 7);
                n -= take;
            }
        } else {
            addRun(lengths[i], 0, 0);
            --n;
            while (n >= 3) {
                const size_t take = std::min<size_t>(n, 6);
                addRun(16, static_cast<int>(take - 3), 2);
                n -= take;
            }
        }
        for (; n > 0; --n) addRun(lengths[i], 0, 0);
        i = end;
    }
    std::array<Code, 19> runCodes;
    buildCodes(runCounts.data(), 19, 7, runCodes.data());
    static constexpr int ORDER[19] = {16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};
    int runCodesUsed = 19;
    while (runCodesUsed > 4 && runCodes[ORDER[runCodesUsed - 1]].length == 0) --runCodesUsed;

    uint64_t cost = 17 + static_cast<uint64_t>(runCodesUsed) * 3;
    for (const Run& r : runs) cost += runCodes[r.symbol].length + r.extraBits;
    for (int i = 0; i < LITERAL_CODES; ++i) {
        cost += static_cast<uint64_t>(literalCounts[i]) * (literals[i].length + (i > 256 ? LENGTH_RANGES[i - 257].extraBits : 0));
    }
    for (int i = 0; i < DISTANCE_CODES; ++i) {
        cost += static_cast<uint64_t>(distanceCounts[i]) * (distances[i].length + DISTANCE_RANGES[i].extraBits);
    }
    if (cost >= static_cast<uint64_t>(size) * 8 + 40 * (size / 65535 + 1)) {
        writeStored(bits, data, size, last);
        return;
    }

    bits.reserve(cost);
    bits.put(last ? 1 : 0, 1);
    bits.put(2, 2);
    bits.put(static_cast<uint32_t>(literalUsed - 257), 5);
    bits.put(static_cast<uint32_t>(distanceUsed - 1), 5);
    bits.put(static_cast<uint32_t>(runCodesUsed - 4), 4);
    for (int i = 0; i < runCodesUsed; ++i) bits.put(runCodes[ORDER[i]].length, 3);
    for (const Run& r : runs) {
        bits.put(runCodes[r.symbol].bits, runCodes[r.symbol].length);
        if (r.extraBits) bits.put(r.extra, r.extraBits);
    }
    for (const Token& t : tokens) {
        if (!t.distance) {
            bits.put(literals[t.value].bits, literals[t.value].length);
            continue;
        }
        const int lengthCode = CODES.length[t.value];
        const CodeRange& lr = LENGTH_RANGES[lengthCode];
        bits.put(literals[257 + lengthCode].bits, literals[257 + lengthCode].length);
        if (lr.extraBits) bits.put(static_cast<uint32_t>(t.value - lr.base), lr.extraBits);
        const int distanceCode = CODES.distanceCode(t.distance);
        const CodeRange& dr = DISTANCE_RANGES[distanceCode];
        bits.put(distances[distanceCode].bits, distances[distanceCode].length);
        if (dr.extraBits) bits.put(static_cast<uint32_t>(t.distance - dr.base), dr.extraBits);
    }
    bits.put(literals[END_OF_BLOCK].bits, literals[END_OF_BLOCK].length);
}

// Hash chains over the last 32 KB of input
class MatchFinder {
public:
    MatchFinder(const uint8_t* data, size_t size, Effort effort)
        : data_(data), size_(size), maxChain_(effort == Effort::Fast ? 1 : 24),
          head_(size_t{1} << HASH_BITS, -1), previous_(effort == Effort::Fast ? 0 : WINDOW, -1) {}

    void insert(size_t pos) {
        if (pos + MIN_MATCH > size_) return;
        int64_t& head = head_[hash(pos)];
        if (!previous_.empty()) previous_[pos % WINDOW] = head;
        head = static_cast<int64_t>(pos);
    }

    // Longest match before `pos` that is longer than `atLeast`; length 0 when there is none
    Token find(size_t pos, int atLeast) const {
        Token best{0, 0};
        if (pos + MIN_MATCH > size_) return best;
        const int limit = static_cast<int>(std::min<size_t>(MAX_MATCH, size_ - pos));
        int bestLength = std::max(atLeast, MIN_MATCH - 1);
        int64_t candidate = head_[hash(pos)];
        for (int i = 0; i < maxChain_ && candidate >= 0 && bestLength < limit; ++i) {
            const size_t distance = pos - static_cast<size_t>(candidate);
            if (distance > WINDOW - 1) break;
            const uint8_t* a = data_ + pos;
            const uint8_t* b = data_ + candidate;
            if (a[bestLength] == b[bestLength] && a[0] == b[0]) {
                int n = 0;
                while (n < limit && a[n] == b[n]) ++n;
                if (n > bestLength) {
                    bestLength = n;
                    best = {static_cast<uint16_t>(n), static_cast<uint16_t>(distance)};
                }
            }
            if (previous_.empty()) break;
            const int64_t older = previous_[static_cast<size_t>(candidate) % WINDOW];
            if (older >= candidate) break; // the slot was reused by a newer position
            candidate = older;
        }
        return best;
    }

private:
    uint32_t hash(size_t pos) const {
        uint32_t v;
        std::memcpy(&v, data_ + pos, 4);
        return (v * 2654435761u) >> (32 - HASH_BITS);
    }

    const uint8_t* data_;
    size_t size_;
    int maxChain_;
    std::vector<int64_t> head_;
    std::vector<int64_t> previous_;
};
} // namespace

void deflateAppend(std::vector<uint8_t>& out, const uint8_t* data, size_t size, Effort effort, bool last) {
    BitWriter bits(out);
    MatchFinder finder(data, size, effort);
    std::vector<Token> tokens;
    tokens.reserve(BLOCK_TOKENS + MAX_MATCH);
    size_t blockStart = 0;
    size_t pos = 0;
    size_t misses = 0;

    while (pos < size) {
        Token match = finder.find(pos, 0);
        finder.insert(pos);
        if (!match.distance) {
            // Noise has no matches worth looking for: a fast pass probes it more and more thinly
            size_t step = 1;
            if (effort == Effort::Fast) step += std::min<size_t>(misses++ >> 5, 15);
            for (; step > 0 && pos < size; --step) tokens.push_back({data[pos++], 0});
        } else {
            misses = 0;
            if (effort == Effort::Small && match.value < 32) {
                // Lazy matching: a literal followed by a longer match beats this match
                const Token next = finder.find(pos + 1, match.value);
                if (next.distance) {
                    tokens.push_back({data[pos++], 0});
                    finder.insert(pos);
                    match = next;
                }
            }
            tokens.push_back(match);
            const size_t end = pos + match.value;
            if (effort == Effort::Small) {
                for (size_t p = pos + 1; p < end; ++p) finder.insert(p);
            } else if (end >= 2) {
                finder.insert(end - 2);
            }
            pos = end;
        }
        if (tokens.size() >= BLOCK_TOKENS) {
            writeBlock(bits, tokens, data + blockStart, pos - blockStart, last && pos == size);
            tokens.clear();
            blockStart = pos;
        }
    }
    if (blockStart < size || (last && size == 0)) {
        writeBlock(bits, tokens, data + blockStart, size - blockStart, last);
    }
    if (!last) writeStored(bits, nullptr, 0, false); // empty stored block: ends on a byte boundary
    bits.alignToByte();
}

uint32_t adler32(const uint8_t* data, size_t size) {
    uint32_t a = 1, b = 0;
    while (size > 0) {
        const size_t n = std::min<size_t>(size, 5552); // largest run that cannot overflow 32 bits
        for (size_t i = 0; i < n; ++i) {
            a += data[i];
            b += a;
        }
        a %= 65521;
        b %= 65521;
        data += n;
        size -= n;
    }
    return (b << 16) | a;
}

uint32_t adler32Combine(uint32_t first, uint32_t second, size_t secondSize) {
    constexpr uint64_t MOD = 65521;
    const uint64_t n = secondSize % MOD;
    const uint64_t a1 = first & 0xffff, b1 = first >> 16;
    const uint64_t a2 = second & 0xffff, b2 = second >> 16;
    const uint64_t a = (a1 + a2 + MOD - 1) % MOD;
    const uint64_t b = (b1 + b2 + n * (a1 + MOD - 1)) % MOD;
    return static_cast<uint32_t>((b << 16) | a);
}

uint32_t crc32(const uint8_t* data, size_t size, uint32_t crc) {
    static const auto TABLES = [] {
        std::array<std::array<uint32_t, 256>, 8> t{};
        for (uint32_t i = 0; i < 256; ++i) {
            uint32_t c = i;
            for (int k = 0; k < 8; ++k) c = (c >> 1) ^ (c & 1 ? 0xedb88320u : 0u);
            t[0][i] = c;
        }
        for (uint32_t i = 0; i < 256; ++i) {
            for (int s = 1; s < 8; ++s) t[s][i] = (t[s - 1][i] >> 8) ^ t[0][t[s - 1][i] & 255];
        }
        return t;
    }();
    crc = ~crc;
    for (; size >= 8; data += 8, size -= 8) {
        crc ^= static_cast<uint32_t>(data[0]) | static_cast<uint32_t>(data[1]) << 8 |
               static_cast<uint32_t>(data[2]) << 16 | static_cast<uint32_t>(data[3]) << 24;
        crc = TABLES[7][crc & 255] ^ TABLES[6][(crc >> 8) & 255] ^ TABLES[5][(crc >> 16) & 255] ^ TABLES[4][crc >> 24] ^
              TABLES[3][data[4]] ^ TABLES[2][data[5]] ^ TABLES[1][data[6]] ^ TABLES[0][data[7]];
    }
    for (; size > 0; ++data, --size) crc = (crc >> 8) ^ TABLES[0][(crc ^ *data) & 255];
    return ~crc;
}

} // namespace tinta
