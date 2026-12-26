#pragma once

#include <algorithm>
#include <cstddef>
#include <system_error>
#include <thread>
#include <vector>

namespace tinta {

// Number of worker threads used by the image routines (at least 1, at most 16)
inline int workerCount() {
    const unsigned int hw = std::thread::hardware_concurrency();
    return static_cast<int>(std::clamp(hw, 1u, 16u));
}

// Splits [0, count) into `parts` contiguous ranges and calls fn(part, begin, end) for each of
// them, one per thread. The calling thread takes the last range, and also any range whose
// thread could not be started, so every range runs exactly once.
template <typename Fn>
void parallelRanges(int count, int parts, Fn&& fn) {
    parts = std::clamp(parts, 1, std::max(1, count));
    const auto bound = [&](int part) {
        return static_cast<int>(static_cast<long long>(count) * part / parts);
    };

    std::vector<std::thread> threads;
    threads.reserve(static_cast<size_t>(parts - 1));
    int started = 0;
    try {
        for (; started < parts - 1; ++started) {
            threads.emplace_back([&fn, &bound, part = started] { fn(part, bound(part), bound(part + 1)); });
        }
    } catch (const std::system_error&) {
        // Out of threads: the remaining ranges run below
    }
    for (int part = started; part < parts; ++part) fn(part, bound(part), bound(part + 1));
    for (auto& thread : threads) thread.join();
}

} // namespace tinta
