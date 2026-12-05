#!/usr/bin/env bash
# Linux arm64 only. The prebuilt Barretenberg library that barretenberg-rs downloads is compiled against LLVM libc++,
# which most Linux distributions (Amazon Linux 2023 among them) do not ship. This script takes the static libc++.a and
# libc++abi.a from the official LLVM 20.1.8 release archive for Linux arm64, checked against a pinned sha256, into
# zktls/third_party/libcxx (git-ignored). build.sh then links them statically through cc-libcxx.sh.
# The archive is large (1,859,437,192 bytes); only the two libraries are kept. To use a copy you already have, set
# LLVM_ARCHIVE to its path (the sha256 is checked all the same).
set -euo pipefail

LLVM_URL="https://github.com/llvm/llvm-project/releases/download/llvmorg-20.1.8/LLVM-20.1.8-Linux-ARM64.tar.xz"
LLVM_SHA256="b855cc17d935fdd83da82206b7a7cfc680095efd1e9e8182c4a05e761958bef8"
MEMBER_DIR="LLVM-20.1.8-Linux-ARM64/lib/aarch64-unknown-linux-gnu"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
parent="$here/third_party"
dest="$parent/libcxx"

if [ "$(uname -s)" != Linux ] || { [ "$(uname -m)" != aarch64 ] && [ "$(uname -m)" != arm64 ]; }; then
  echo "error: fetch-libcxx.sh is for Linux arm64 (aarch64) builds only" >&2
  exit 1
fi

if [ -f "$dest/libc++.a" ] && [ -f "$dest/libc++abi.a" ] && [ "$(cat "$dest/SOURCE_SHA256" 2>/dev/null)" = "$LLVM_SHA256" ]; then
  echo "libc++ already present (from archive sha256 $LLVM_SHA256): $dest"
  exit 0
fi
if [ -e "$dest" ]; then
  echo "error: $dest exists but was not written by this script for archive $LLVM_SHA256." >&2
  echo "Remove it and run this script again." >&2
  exit 1
fi

mkdir -p "$parent"
tmp="$(mktemp -d "$parent/.libcxx-fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

archive="${LLVM_ARCHIVE:-}"
if [ -z "$archive" ]; then
  archive="$tmp/llvm.tar.xz"
  curl -fL --retry 3 -o "$archive" "$LLVM_URL"
fi
got="$(sha256sum "$archive" | cut -d' ' -f1)"
if [ "$got" != "$LLVM_SHA256" ]; then
  echo "error: sha256 $got, expected $LLVM_SHA256" >&2
  exit 1
fi

mkdir "$tmp/x" "$tmp/out"
tar -xJf "$archive" -C "$tmp/x" "$MEMBER_DIR/libc++.a" "$MEMBER_DIR/libc++abi.a"
cp "$tmp/x/$MEMBER_DIR/libc++.a" "$tmp/x/$MEMBER_DIR/libc++abi.a" "$tmp/out/"
chmod 0644 "$tmp/out/libc++.a" "$tmp/out/libc++abi.a"
echo "$LLVM_SHA256" > "$tmp/out/SOURCE_SHA256"
mv "$tmp/out" "$dest"
echo "libc++ extracted from LLVM 20.1.8 (archive sha256 $LLVM_SHA256): $dest"
