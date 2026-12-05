#!/usr/bin/env bash
# Linker wrapper for Linux arm64 builds (set by build.sh as the Cargo linker for aarch64-unknown-linux-gnu): links the
# static LLVM libc++/libc++abi from third_party/libcxx (fetch-libcxx.sh) that the prebuilt Barretenberg library needs.
# The archives are passed by absolute path, so no other libc++ on a -L search path can take their place.
# The C compiler driver is `cc` unless ZKTLS_LINK_CC names another one.
# Cargo does not track this file, the archives or ZKTLS_LINK_CC: after changing any of them, rebuild the binary
# (`touch runner/src/main.rs` before ./build.sh, or `cargo clean --release -p zktls-delivery-phase3` in runner/).
set -euo pipefail
lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/third_party/libcxx"
exec "${ZKTLS_LINK_CC:-cc}" "$@" "$lib/libc++.a" "$lib/libc++abi.a" -lpthread -ldl -lm -lgcc
