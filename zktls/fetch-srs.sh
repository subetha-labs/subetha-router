#!/usr/bin/env bash
# Download the BN254 G1 points of the Aztec Ignition ceremony (structured reference string) that the
# `delivery` binary uses for proving and verifying: the first 134,283,392 bytes of
# https://crs.aztec.network/g1.dat, checked against a pinned sha256. Output: zktls/srs/bn254_g1.dat
# (git-ignored, never committed). Point the binary at it with DELIVERY_SRS_DAT.
set -euo pipefail

SRS_URL="https://crs.aztec.network/g1.dat"
SRS_BYTES=134283392
SRS_SHA256="7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="$here/srs"
out="$dir/bn254_g1.dat"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

mkdir -p "$dir"
if [ -f "$out" ] && [ "$(sha256_of "$out")" = "$SRS_SHA256" ]; then
  echo "SRS already present and verified: $out"
  exit 0
fi

# A unique temporary file in the same directory (so the final rename is atomic), removed on any failure.
tmp="$(mktemp "$dir/.bn254_g1.dat.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
curl -fL --retry 3 --range "0-$((SRS_BYTES - 1))" -o "$tmp" "$SRS_URL"

size="$(wc -c < "$tmp" | tr -d ' ')"
if [ "$size" != "$SRS_BYTES" ]; then
  echo "error: downloaded $size bytes, expected $SRS_BYTES" >&2
  exit 1
fi
got="$(sha256_of "$tmp")"
if [ "$got" != "$SRS_SHA256" ]; then
  echo "error: sha256 $got, expected $SRS_SHA256" >&2
  exit 1
fi
chmod 0644 "$tmp"
mv "$tmp" "$out"
trap - EXIT
echo "SRS verified (sha256 $SRS_SHA256): $out"
echo "Use it with: export DELIVERY_SRS_DAT=\"$out\""
