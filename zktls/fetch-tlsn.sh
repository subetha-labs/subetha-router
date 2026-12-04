#!/usr/bin/env bash
# Fetch upstream TLSNotary (github.com/tlsnotary/tlsn, MIT OR Apache-2.0) at the pinned commit into
# zktls/third_party/tlsn. The runner uses four of its crates as path dependencies (see runner/Cargo.toml).
# The checkout is not modified and is not committed (zktls/third_party/ is git-ignored).
set -euo pipefail

TLSN_URL="https://github.com/tlsnotary/tlsn"
TLSN_COMMIT="5f67389de3f8962227fddffd71d78a852acc9b01"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
parent="$here/third_party"
dest="$parent/tlsn"

is_clean_pin() {
  [ -d "$1/.git" ] &&
    [ "$(git -C "$1" rev-parse --verify --quiet HEAD 2>/dev/null)" = "$TLSN_COMMIT" ] &&
    [ -z "$(git -C "$1" status --porcelain --ignored)" ]
}

if [ -e "$dest" ]; then
  if is_clean_pin "$dest"; then
    echo "tlsn already at $TLSN_COMMIT (clean): $dest"
    exit 0
  fi
  echo "error: $dest exists but is not a clean checkout of $TLSN_COMMIT." >&2
  echo "Remove it and run this script again." >&2
  exit 1
fi

# Fetch into a fresh temporary directory next to the destination; publish it only after verification.
mkdir -p "$parent"
tmp="$(mktemp -d "$parent/.tlsn-fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

git -C "$tmp" init -q
git -C "$tmp" remote add origin "$TLSN_URL"
git -C "$tmp" fetch -q --depth 1 origin "$TLSN_COMMIT"
git -C "$tmp" checkout -q --detach FETCH_HEAD

if ! is_clean_pin "$tmp"; then
  echo "error: fetched checkout is not a clean checkout of $TLSN_COMMIT" >&2
  exit 1
fi
mv "$tmp" "$dest"
trap - EXIT
echo "tlsn fetched at $TLSN_COMMIT: $dest"
