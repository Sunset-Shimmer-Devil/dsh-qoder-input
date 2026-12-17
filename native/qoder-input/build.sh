#!/bin/bash
# 构建 qoder-input 原生 helper。
# 产物：bin/qoder-input（优先 universal arm64+x86_64，失败则回退本机架构）。
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$DIR/Sources/main.swift"
OUT="$DIR/bin"
mkdir -p "$OUT"

TMP="$OUT/.build"
rm -rf "$TMP"
mkdir -p "$TMP"

build_one() {
  local target="$1" name="$2"
  swiftc -O -whole-module-optimization \
    -target "$target" \
    -framework AppKit -framework ApplicationServices -framework CoreGraphics \
    "$SRC" -o "$TMP/$name" 2>&1
}

echo "==> compiling x86_64"
build_one "x86_64-apple-macos13.0" "qoder-input-x86_64"

echo "==> compiling arm64"
ARM_OK=0
if build_one "arm64-apple-macos13.0" "qoder-input-arm64"; then
  ARM_OK=1
else
  echo "    arm64 slice unavailable in this toolchain; shipping x86_64 only"
fi

if [ "$ARM_OK" = "1" ]; then
  lipo -create -output "$OUT/qoder-input" "$TMP/qoder-input-x86_64" "$TMP/qoder-input-arm64"
else
  cp "$TMP/qoder-input-x86_64" "$OUT/qoder-input"
fi

chmod +x "$OUT/qoder-input"
codesign --force --sign - "$OUT/qoder-input" >/dev/null 2>&1 || true
rm -rf "$TMP"

echo "==> built $OUT/qoder-input"
lipo -info "$OUT/qoder-input" 2>/dev/null || file "$OUT/qoder-input"
codesign -dv "$OUT/qoder-input" 2>&1 | grep -E "Identifier|Signature" | head -3 || true
