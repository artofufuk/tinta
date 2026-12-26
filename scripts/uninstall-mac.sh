#!/usr/bin/env bash
set -euo pipefail

EXT_ID="com.artofufuk.tinta"
TARGET_LINK="$HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"

if [ -L "$TARGET_LINK" ] || [ -e "$TARGET_LINK" ]; then
  rm -rf "$TARGET_LINK"
  echo "Removed $TARGET_LINK"
else
  echo "Tinta is not installed at $TARGET_LINK"
fi
