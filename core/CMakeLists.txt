cmake_minimum_required(VERSION 3.16)
project(tinta_core LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Threads REQUIRED)

add_library(tinta_core_lib STATIC
  src/color_spaces.cpp
  src/curves.cpp
  src/acv_codec.cpp
  src/pixel_pipeline.cpp
  src/preflight.cpp
)
target_include_directories(tinta_core_lib PUBLIC include)
target_link_libraries(tinta_core_lib PUBLIC Threads::Threads)

if(MSVC)
  target_compile_options(tinta_core_lib PRIVATE /O2 /W4)
else()
  target_compile_options(tinta_core_lib PRIVATE -O3 -Wall -Wextra)
endif()

add_executable(tinta-core src/main.cpp)
target_link_libraries(tinta-core PRIVATE tinta_core_lib)
set_target_properties(tinta-core PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_SOURCE_DIR}/../bin"
)

add_executable(tinta-core-tests src/test_core.cpp)
target_link_libraries(tinta-core-tests PRIVATE tinta_core_lib)
