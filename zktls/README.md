# zkTLS `delivery` binary

Source of the `delivery` binary that the Router's private purchases run (`router.private.deliveryBin`,
`docs/zktls-router-design.md`, `docs/zktls-router-proxy-design.md`). One binary holds every role of a private purchase:
the Payer's key generation and decryption, the Executor's TLS session and proofs, and the Verifier the Router starts.
It is built on TLSNotary (MPC-TLS and proxy-TLS) and two Noir circuits proved with Barretenberg.

## Provenance

This code is **pre-existing work**. It was developed in a private SubEtha Labs research repository and is imported here
from that repository's commit `2e51fbb` (2026-10-26) as a fresh copy, without its history. The import changes only the
layout and the build:

| Here | Private repository @ `2e51fbb` | Change |
|---|---|---|
| `runner/src/**` | `phase3/runner/src/**` | none (same bytes) |
| `runner/Cargo.lock`, `runner/rust-toolchain.toml` | `phase5/runner/` | none (same bytes) |
| `runner/Cargo.toml` | `phase5/runner/Cargo.toml` | the four tlsn path dependencies point at `../third_party/tlsn`, the bin path at `src/main.rs`, comments |
| `noir/`, `noir_request/` (`Nargo.toml`, `src/`) | `phase3/noir/`, `phase3/noir_request/` | none (same bytes) |
| `noir/target/delivery.json`, `noir_request/target/request_binding.json` | same paths | recompiled with the same `nargo` from a neutral directory so the debug file map holds no local home paths; `bytecode`, `abi`, `hash`, `debug_symbols` and `noir_version` are identical to the originals (see "Circuits") |

Code comments still name the private repository's documents (`phase3/DESIGN.md`, `phase5/PROXY-DESIGN.md`, …); those
documents are not part of this repository. The Router-side contract is in `docs/zktls-router-*.md`.

## Layout

```
zktls/
  runner/            Rust crate `zktls-delivery-phase3`, binary `delivery` (toolchain 1.95.0, pinned in rust-toolchain.toml)
  noir/              delivery circuit (Noir) and its compiled artifact target/delivery.json
  noir_request/      request-binding circuit (Noir, with Noir tests) and target/request_binding.json
  fetch-tlsn.sh      fetches github.com/tlsnotary/tlsn at the pinned commit into third_party/tlsn (git-ignored)
  fetch-srs.sh       downloads the BN254 SRS into srs/bn254_g1.dat (git-ignored) and checks its sha256
  fetch-libcxx.sh    Linux arm64 only: static LLVM libc++/libc++abi into third_party/libcxx (git-ignored), sha256-checked
  cc-libcxx.sh       Linux arm64 only: linker wrapper that links them (set by build.sh)
  build.sh           cargo build/test --release --locked, remapping Rust source paths (--remap-path-prefix)
  third_party_licenses.py   writes THIRD_PARTY_LICENSES for a built binary
  licenses/          licence texts of the third-party Noir source embedded in the compiled circuits
  THIRD_PARTY.md     third-party components, pins and licences
```

The compiled circuits are embedded in the binary (`include_str!` in `runner/src/zk.rs` and `runner/src/zk_request.rs`),
so `noir/` and `noir_request/` must stay siblings of `runner/`. Building the binary does not need `nargo`.

## Build (macOS arm64; verified)

Requirements: `rustup` (the toolchain 1.95.0 is installed from `rust-toolchain.toml`), `git`, `curl`, a C/C++
toolchain (Xcode command line tools). Network access on the first build: Cargo fetches crates and git dependencies,
and the build script of `barretenberg-rs` downloads the prebuilt Barretenberg static library from the Aztec release
`v4.2.0-aztecnr-rc.2` (see `THIRD_PARTY.md`).

```sh
cd zktls
./fetch-tlsn.sh          # tlsn @ 5f67389de3f8962227fddffd71d78a852acc9b01 -> third_party/tlsn (checks HEAD)
./fetch-srs.sh           # 134,283,392 bytes -> srs/bn254_g1.dat (checks sha256 7eaff854…fb25)
./build.sh               # -> runner/target/release/delivery
DELIVERY_SRS_DAT="$PWD/srs/bn254_g1.dat" ./build.sh test     # 69 Rust tests
runner/target/release/delivery capabilities                  # {"tls_modes":["mpc","proxy"]}
python3 third_party_licenses.py                              # -> runner/target/release/THIRD_PARTY_LICENSES
shasum -a 256 runner/target/release/delivery
```

`build.sh` passes `--remap-path-prefix` for `$HOME`, `$CARGO_HOME` and this directory (through
`CARGO_ENCODED_RUSTFLAGS`, so paths with spaces work and existing flags are kept), so Rust panic locations and debug
paths read `/cargo/…`, `/zktls/…` instead of the build machine's paths. It covers what rustc emits; native libraries
built or downloaded by build scripts are outside it. Check the result with `strings` (the macOS arm64 build recorded in
`docs/zktls-public-import.md` had no home-directory path). A plain `cargo build --release --locked` in `runner/` also
works, but embeds those paths.

## Build (Linux arm64; verified on Amazon Linux 2023)

The prebuilt Barretenberg library is compiled against LLVM libc++, which Amazon Linux 2023 (and most glibc
distributions) do not ship. `fetch-libcxx.sh` takes the static `libc++.a` and `libc++abi.a` from the official LLVM
20.1.8 release archive for Linux arm64 (`LLVM-20.1.8-Linux-ARM64.tar.xz`, 1,859,437,192 bytes, sha256
`b855cc17d935fdd83da82206b7a7cfc680095efd1e9e8182c4a05e761958bef8`) into `third_party/libcxx/` (git-ignored; the
archive itself is not kept; set `LLVM_ARCHIVE` to the path of a copy you already have). On Linux, `build.sh` then sets
`cc-libcxx.sh` as the Cargo linker for `aarch64-unknown-linux-gnu` (unless `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER`
is already set), which links them statically by absolute path. Other Linux architectures are refused (not verified).
Cargo does not track the wrapper, the two archives or `ZKTLS_LINK_CC` (another C driver for the wrapper): after
changing any of them, `touch runner/src/main.rs` before `./build.sh` so that the binary is linked again.

Requirements (Amazon Linux 2023 arm64): `dnf install clang cmake pkgconf-pkg-config openssl-devel gcc gcc-c++ make git
xz tar python3`, and `rustup` (the toolchain comes from `rust-toolchain.toml`). The same network access as on macOS,
plus the LLVM archive download.

```sh
cd zktls
./fetch-tlsn.sh
./fetch-srs.sh
./fetch-libcxx.sh        # -> third_party/libcxx/{libc++.a,libc++abi.a} (checks the archive sha256)
./build.sh               # links with cc-libcxx.sh
DELIVERY_SRS_DAT="$PWD/srs/bn254_g1.dat" ./build.sh test     # 69 Rust tests; add -- --test-threads=1 below ~4 GiB RAM
runner/target/release/delivery capabilities
python3 third_party_licenses.py                              # adds the libc++/libc++abi notices on Linux
sha256sum runner/target/release/delivery
```

The binary's dynamic dependencies are only the system `libstdc++`, `libgcc_s`, `libm` and `libc` (libc++ is
static). The verified build (container `amazonlinux:2023`, arm64) is recorded in `docs/zktls-public-import.md`.

The binary is not bit-for-bit reproducible across machines (linker and toolchain differences). Pin the hash of the
file you actually run (below).

## SRS (`DELIVERY_SRS_DAT`)

The binary reads the SRS from the file named by the environment variable **`DELIVERY_SRS_DAT`**. Without it, the
Noir prover library downloads the SRS from `crs.aztec.network` at run time. The Router passes `DELIVERY_SRS_DAT` from
`router.private.srsPath` and checks the file against `router.private.srsSha256` at start. `fetch-srs.sh` writes the
file and checks sha256 `7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25`.

## Subcommands

All roles are separate processes of the same binary. Arguments are `--name value` pairs; unknown subcommands are
refused.

| Subcommand | Role | What it does |
|---|---|---|
| `payer-keygen` | Payer | Creates the Payer's key pair (`secret.json`, 0600) and the order (`order.json`, 0644: target, method, body commitment). For POST it also writes `request_private.json` (0600) with the **plaintext** body (hex) and salt, which the Payer hands to the Executor; it is not encrypted. The Router-side intent is built by `tools/private-payer.ts`, not here |
| `payer-finalize-order` | Payer | Writes the final order bound to the intent and to the payment header the Router released. **The output file is created with mode 0644 and contains that header (a bearer)**: keep it in a directory only the Payer can read (e.g. `umask 077`, a 0700 directory, as `tools/private-payer.ts` does) |
| `verifier-serve` | Verifier (started by the Router) | Runs the TLSNotary verifier side of one session for one order, `--tls-mode mpc` or `proxy` (proxy: relays the Provider's TLS ciphertext and prints only fixed failure phrases), and writes the verifier record `record.json` (or `failure.json`) |
| `capabilities` | Router gate | Prints the supported TLS modes as exact JSON (`{"tls_modes":["mpc","proxy"]}`); the Router refuses a binary without the mode a profile needs |
| `executor-session` | Executor | Runs the prover side of the session against the Verifier and the Provider |
| `executor-prove` | Executor | Produces the Noir proofs (request binding, delivery) over the session transcript (`bundle.json`) |
| `verifier-verify` | Verifier | Checks the proofs in the bundle against the order and the verifier record and writes `verify_result.json` |
| `payer-decrypt` | Payer | Checks the record and the bundle against the order and decrypts the delivered body locally |
| `negative` | test | Cryptographic negative suite on real outputs (tampered proofs, records, bundles must be refused) |
| `fixture-serve` | test | Local HTTPS fixture Provider with the tlsn test CA |
| `bench` | test | Timing of the proving steps |

Files written by the subcommands use fixed modes (some 0644); the private ones are 0600. When running them by hand,
use directories only the role's owner can read.

The Router uses `verifier-serve`, `verifier-verify` and `capabilities` (`src/private/verifier.ts`); the Payer tool
`tools/private-payer.ts` runs the Payer and Executor subcommands.

## Using the binary with the Router

- Router config: `router.private.deliveryBin` = absolute path of the binary, `router.private.deliveryBinSha256` = its
  sha256 (the Router refuses to start when the file differs), `srsPath` / `srsSha256` for the SRS. A new binary means a
  new hash; quotes issued under the old one come back `quote_changed` once (`docs/zktls-router-proxy-requirements.md`).
- `tools/private-payer.ts` and the wire tests (`tests/wire/private-x402.test.ts`, via `tests/fixtures/private/lab.ts`)
  default to this directory: binary `zktls/runner/target/release/delivery`, SRS `zktls/srs/bn254_g1.dat`, fixture CA
  from `zktls/third_party/tlsn`. Overrides: `SUBETHA_ZKTLS_DELIVERY_BIN` (binary, payer tool only),
  `SUBETHA_ZKTLS_LAB_DIR` (a directory in this layout or the earlier private layout), `SUBETHA_ZKTLS_SRS_DAT`.

## Circuits

`noir/target/delivery.json` and `noir_request/target/request_binding.json` were recompiled with
`nargo 1.0.0-beta.19` (`noirc 1.0.0-beta.19+74d6be658e1ad252f87943292ba09bdd4da80bd4`) from a copy of these
directories under `/tmp`, with `HOME` set to a directory under `/tmp` holding `noir-lang/sha256` v0.3.0. Compared field
by field with the artifacts in the private repository, `bytecode`, `abi`, `hash`, `debug_symbols` and
`noir_version` are identical; only the `path` strings in `file_map` changed (the source text per file is identical).
Bytecode sha256 (of the base64 string): delivery `2091e404ebd32f9e646ec2c1211d45d86e2d99cb78bf8d579012189631335781`,
request binding `d421aaa572e062e057e47f684e8918bee292871bca142304ff7e10f96208912c`. The verification keys are derived at
run time from the bytecode and the SRS, so they are unchanged too.

To recompile and compare: copy `noir/` and `noir_request/` without `target/` to a temporary directory, run
`nargo compile` (and `nargo test` in `noir_request/`, 10 tests) with that exact `nargo` version, and compare the
`bytecode` and `abi` fields with the committed files.

## Licence

The SubEtha code in this directory is MIT, as the rest of the repository (`LICENSE`). Third-party components keep
their own licences; see `THIRD_PARTY.md`, and ship `THIRD_PARTY_LICENSES` (from `third_party_licenses.py`) next to any
distributed binary.
