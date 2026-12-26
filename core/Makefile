CXX ?= c++
CXXFLAGS := -std=c++20 -O3 -Wall -Wextra -pthread -Iinclude
BUILD := build/make
OUT := ../bin/tinta-core
TEST_OUT := ../bin/tinta-core-tests

LIB_OBJS := $(patsubst src/%.cpp,$(BUILD)/%.o,$(filter-out src/main.cpp,$(wildcard src/*.cpp)))
OBJS := $(LIB_OBJS) $(BUILD)/main.o $(BUILD)/core_tests.o

.PHONY: all test clean

all: $(OUT)

$(OUT): $(LIB_OBJS) $(BUILD)/main.o | ../bin
	$(CXX) $(CXXFLAGS) $^ -o $@

$(TEST_OUT): $(LIB_OBJS) $(BUILD)/core_tests.o | ../bin
	$(CXX) $(CXXFLAGS) $^ -o $@

$(BUILD)/%.o: src/%.cpp | $(BUILD)
	$(CXX) $(CXXFLAGS) -MMD -MP -c $< -o $@

$(BUILD)/%.o: tests/%.cpp | $(BUILD)
	$(CXX) $(CXXFLAGS) -MMD -MP -c $< -o $@

../bin $(BUILD):
	@mkdir -p $@

test: $(TEST_OUT)
	$(TEST_OUT)

clean:
	rm -rf $(BUILD) $(OUT) $(TEST_OUT)

-include $(OBJS:.o=.d)
