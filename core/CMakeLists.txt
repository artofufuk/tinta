cmake_minimum_required(VERSION 3.16)
project(tinta_core LANGUAGES CXX)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Threads REQUIRED)

add_library(tinta_core_lib STATIC
  src/acv_codec.cpp
  src/color_spaces.cpp
  src/curves.cpp
  src/deflate.cpp
  src/grade_header.cpp
  src/pixel_pipeline.cpp
  src/png_writer.cpp
  src/preflight.cpp
)
target_include_directories(tinta_core_lib PUBLIC include)
target_link_libraries(tinta_core_lib PUBLIC Threads::Threads)

if(MSVC)
  target_compile_options(tinta_core_lib PRIVATE /W4)
else()
  target_compile_options(tinta_core_lib PRIVATE -O3 -Wall -Wextra)
endif()

# The generator expression keeps multi-config generators such as Visual Studio from adding a
# Release/ folder, where the panel would not find the binary
add_executable(tinta-core src/main.cpp)
target_link_libraries(tinta-core PRIVATE tinta_core_lib)
set_target_properties(tinta-core PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "$<1:${CMAKE_CURRENT_SOURCE_DIR}/../bin>"
)

enable_testing()
add_executable(tinta-core-tests tests/core_tests.cpp)
target_link_libraries(tinta-core-tests PRIVATE tinta_core_lib)
add_test(NAME tinta-core-tests COMMAND tinta-core-tests)
