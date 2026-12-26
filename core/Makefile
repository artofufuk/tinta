CXX ?= clang++
CXXFLAGS := -std=c++20 -O3 -Wall -Wextra -pthread -Iinclude
LIB_SRCS := src/color_spaces.cpp src/curves.cpp src/acv_codec.cpp src/pixel_pipeline.cpp src/preflight.cpp
HEADERS := include/tinta/color_spaces.hpp include/tinta/curves.hpp include/tinta/acv_codec.hpp include/tinta/pixel_pipeline.hpp include/tinta/preflight.hpp
OUT := ../bin/tinta-core
TEST_OUT := ../bin/tinta-core-tests

.PHONY: all test clean

all: $(OUT)

$(OUT): $(LIB_SRCS) src/main.cpp $(HEADERS)
	@mkdir -p ../bin
	$(CXX) $(CXXFLAGS) $(LIB_SRCS) src/main.cpp -o $(OUT)

test: $(TEST_OUT)
	$(TEST_OUT)

$(TEST_OUT): $(LIB_SRCS) src/test_core.cpp $(HEADERS)
	@mkdir -p ../bin
	$(CXX) $(CXXFLAGS) $(LIB_SRCS) src/test_core.cpp -o $(TEST_OUT)

clean:
	rm -f $(OUT) $(TEST_OUT)
