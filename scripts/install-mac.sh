#!/usr/bin/env bash
set -euo pipefail

EXT_ID="com.artofufuk.tinta"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CEP_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
TARGET_LINK="$CEP_DIR/$EXT_ID"

echo "Installing Tinta for Adobe Illustrator (macOS)..."

# Build C++20 native core engine if compiler is available
if command -v clang++ >/dev/null 2>&1 || command -v c++ >/dev/null 2>&1; then
  echo "Building C++20 native core (bin/tinta-core)..."
  make -C "$PROJECT_DIR/core" || echo "Warning: C++20 build failed; photos are graded in JavaScript."
fi

# Enable unsigned CEP extensions (PlayerDebugMode) for CSXS 9 through 15
for ver in 9 10 11 12 13 14 15; do
  defaults write "com.adobe.CSXS.$ver" PlayerDebugMode 1
done

mkdir -p "$CEP_DIR"

if [ -L "$TARGET_LINK" ] || [ -e "$TARGET_LINK" ]; then
  rm -rf "$TARGET_LINK"
fi

mkdir -p "$TARGET_LINK"
rsync -a --delete --exclude='.git' --exclude='tests' --exclude='scripts' --exclude='core' --exclude='bin/tinta-core-tests' "$PROJECT_DIR/" "$TARGET_LINK/"

echo ""
echo "Tinta installed successfully!"
echo "  Installed to: $TARGET_LINK"
echo ""
echo "Next steps:"
echo "  1. Restart Adobe Illustrator."
echo "  2. Open: Window > Extensions (legacy) > Tinta"
