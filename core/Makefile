CXX ?= clang++
CXXFLAGS := -std=c++20 -O3 -Wall -Wextra -Iinclude
OUT := ../bin/tinta-core
TEST_OUT := ../bin/tinta-core-tests

.PHONY: all test clean

all: $(OUT)

$(OUT): src/tinta_core.cpp src/main.cpp include/tinta_core.hpp
	@mkdir -p ../bin
	$(CXX) $(CXXFLAGS) src/tinta_core.cpp src/main.cpp -o $(OUT)

test: $(TEST_OUT)
	$(TEST_OUT)

$(TEST_OUT): src/tinta_core.cpp src/test_core.cpp include/tinta_core.hpp
	@mkdir -p ../bin
	$(CXX) $(CXXFLAGS) src/tinta_core.cpp src/test_core.cpp -o $(TEST_OUT)

clean:
	rm -f $(OUT) $(TEST_OUT)
