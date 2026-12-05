#!/usr/bin/env bash
# Build the `delivery` binary (release, locked) without embedding the build machine's home or checkout
# paths: rustc rewrites source paths in panic locations and debug info with --remap-path-prefix.
# Usage: ./build.sh [build|test] [cargo args...]   (default: build). Tests use the same flags, so they
# reuse the release build instead of rebuilding every dependency. Run ./fetch-tlsn.sh first.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cargo_home="${CARGO_HOME:-$HOME/.cargo}"

if [ ! -d "$here/third_party/tlsn/crates/tlsn" ]; then
  echo "error: $here/third_party/tlsn is missing; run ./fetch-tlsn.sh first" >&2
  exit 1
fi

# Order matters: rustc applies the last matching prefix, so the more specific ones come last.
# Passed through CARGO_ENCODED_RUSTFLAGS (arguments separated by 0x1f), which Cargo prefers over RUSTFLAGS: paths
# may contain spaces, and flags already set in either variable are kept in front of ours.
sep=$'\x1f'
flags=""
if [ -n "${CARGO_ENCODED_RUSTFLAGS+set}" ]; then
  flags="$CARGO_ENCODED_RUSTFLAGS" # set (even empty): Cargo would ignore RUSTFLAGS, so do we
elif [ -n "${RUSTFLAGS:-}" ]; then
  # Cargo splits RUSTFLAGS on any whitespace (spaces, tabs, newlines); unquoted expansion with IFS does the same.
  set -f
  for f in $RUSTFLAGS; do flags="${flags:+$flags$sep}$f"; done
  set +f
fi
for m in "$HOME=/home" "$cargo_home=/cargo" "$here=/zktls"; do
  flags="${flags:+$flags$sep}--remap-path-prefix=$m"
done
export CARGO_ENCODED_RUSTFLAGS="$flags"
unset RUSTFLAGS

# Linux: the prebuilt Barretenberg library needs LLVM libc++, linked statically by cc-libcxx.sh from
# third_party/libcxx (fetch-libcxx.sh). Verified on Linux arm64 only. A linker already set for this target is kept.
if [ "$(uname -s)" = Linux ]; then
  case "$(uname -m)" in
    aarch64 | arm64) ;;
    *) echo "error: Linux builds are verified on arm64 (aarch64) only; this machine is $(uname -m)" >&2; exit 1 ;;
  esac
  if [ -z "${CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER:-}" ]; then
    if [ ! -f "$here/third_party/libcxx/libc++.a" ] || [ ! -f "$here/third_party/libcxx/libc++abi.a" ]; then
      echo "error: $here/third_party/libcxx is missing; run ./fetch-libcxx.sh first" >&2
      exit 1
    fi
    export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER="$here/cc-libcxx.sh"
  fi
fi

cmd="${1:-build}"
[ $# -gt 0 ] && shift
case "$cmd" in
  build | test) ;;
  *) echo "usage: $0 [build|test] [cargo args...]" >&2; exit 2 ;;
esac

cd "$here/runner"
cargo "$cmd" --release --locked "$@"
if [ "$cmd" = build ]; then echo "built: $here/runner/target/release/delivery"; fi
