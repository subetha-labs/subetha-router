# Public source of the zkTLS `delivery` binary (`zktls/`)

Date: 2026-12-05. Owner approval (2026-12-05): publish the minimal zkTLS source set in this public repository as a pull
request, remove the owner's local home paths from the compiled circuits, keep the private research repository's
history private (fresh copy only). Not merged by the author.

## 1. Disclosure: pre-existing work

> **Pre-existing work.** The zkTLS component in `zktls/` of the SubEtha Router (the `delivery` binary: TLSNotary-based
> proxy/MPC-TLS session, request-binding and delivery Noir circuits, and the payer/executor/verifier commands) was
> developed before this event in a private SubEtha Labs research repository, up to commit `2e51fbb` (2026-10-26).
> During ETHGlobal Agentic Markets we published that existing code, unchanged, in the public MIT-licensed Router
> repository so that judges and users can build the binary from source. The import is not new work done for the
> hackathon; it carries only layout and build changes (dependency paths, build/fetch scripts, licence notices, and the
> compiled circuits recompiled without local paths, with identical bytecode). Third-party components (TLSNotary,
> noir-rs, Noir, Barretenberg) are used unmodified under their own licences, listed in `zktls/THIRD_PARTY.md`.

The Router already ran this binary (by path and sha256, `router.private.deliveryBin`) since the zkTLS increments of
October 2026 (`docs/zktls-router-*.md`); only its source location changes.

## 2. What was imported

A fresh copy of 20 files from the private repository at `2e51fbb` (`git archive`), no history:

| `zktls/` | Source @ `2e51fbb` | Change |
|---|---|---|
| `runner/src/` (10 `.rs` files + `testdata/verifier_record_mpc.golden.json`) | `phase3/runner/src/` | none |
| `runner/Cargo.lock`, `runner/rust-toolchain.toml` | `phase5/runner/` | none |
| `runner/Cargo.toml` | `phase5/runner/Cargo.toml` | tlsn path dependencies → `../third_party/tlsn/…`, bin path → `src/main.rs`, comments |
| `noir/{Nargo.toml,src/main.nr}`, `noir_request/{Nargo.toml,src/main.nr,src/tests.nr}` | `phase3/noir*/` | none |
| `noir/target/delivery.json`, `noir_request/target/request_binding.json` | same | recompiled, identical bytecode (§3.1) |

New: `zktls/README.md` (build, test, subcommands, `DELIVERY_SRS_DAT`, provenance), `zktls/THIRD_PARTY.md`,
`zktls/fetch-tlsn.sh` (tlsn at `5f67389de3f8962227fddffd71d78a852acc9b01`, HEAD checked), `zktls/fetch-srs.sh` (SRS with
sha256 check), `zktls/build.sh` (`--remap-path-prefix`), `zktls/third_party_licenses.py` (THIRD_PARTY_LICENSES for a
binary), `zktls/licenses/` (licence texts of the Noir standard library and `noir-lang/sha256` source embedded in the
compiled circuits). Repository: `.gitignore` (`zktls/third_party/`, `zktls/srs/`, `zktls/runner/target/`), `.dockerignore`
(`zktls`, so the Router image does not change).

Router side (no change in `src/`): `tools/private-payer.ts` and `tests/fixtures/private/lab.ts` default to `zktls/`
instead of the owner's local lab checkout. Precedence in the payer tool: an explicit `--lab-dir` / `labDir`, then
`SUBETHA_ZKTLS_DELIVERY_BIN`, then `SUBETHA_ZKTLS_LAB_DIR`, then `zktls/`. A directory is read in either layout
(`runner/Cargo.toml` present → `zktls/` layout, else the earlier `phase5/` layout). The SRS default is
`zktls/srs/bn254_g1.dat`.

## 3. Verification (macOS arm64, 2026-12-05)

### 3.1 Circuits: bytecode equality

Recompiled with the same compiler (`nargo 1.0.0-beta.19`, `noirc 1.0.0-beta.19+74d6be658e1ad252f87943292ba09bdd4da80bd4`)
from a copy under `/tmp` with `HOME` under `/tmp`. Field-by-field comparison with the private repository's artifacts:

| Artifact | `bytecode` | `abi` | `hash` | `debug_symbols` | `noir_version` | `file_map` |
|---|---|---|---|---|---|---|
| `delivery.json` | identical | identical | identical | identical | identical | same file ids and source text; only `path` strings differ |
| `request_binding.json` | identical | identical | identical | identical | identical | same |

| Artifact | bytecode sha256 (base64 string, old = new) | file sha256 old → new |
|---|---|---|
| `delivery.json` | `2091e404ebd32f9e646ec2c1211d45d86e2d99cb78bf8d579012189631335781` | `649db279…0739d` → `ae32d48e08a251efba2d1b57c14ffabd2c5e03d2538d33313cb506b214bebae1` |
| `request_binding.json` | `d421aaa572e062e057e47f684e8918bee292871bca142304ff7e10f96208912c` | `bdbb56e0…c6e08` → `a8fe360001b37ae5d54bb9eb77d5fb8f7d49e5f30681156cd3e5c4429c8fb579` |

Home paths in `file_map`: 2 per artifact before, 0 after. The verification keys are computed at run time from the
bytecode and the SRS, so they cannot differ. `nargo test` in `noir_request/`: 10 passed.

### 3.2 Binary

| Check | Result |
|---|---|
| `./fetch-tlsn.sh` | tlsn fetched at `5f67389…`, HEAD verified; second run reports the clean checkout |
| `./fetch-srs.sh` | verified an existing copy (sha256 `7eaff854…fb25`). The download branch was not exercised in this run |
| `./build.sh` (`cargo build --release --locked`, toolchain 1.95.0) | OK, 1 min 29 s |
| sha256 of `zktls/runner/target/release/delivery` | **`fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e`** (48,370,896 bytes) |
| `strings delivery`: macOS home-directory paths, the owner's username, the private research directory name | 0 each |
| `DELIVERY_SRS_DAT=… ./build.sh test` | 69 passed, 0 failed |
| `delivery capabilities` | `{"tls_modes":["mpc","proxy"]}`, exit 0 (same bytes as the previous binary) |
| Private repository's local proxy end-to-end script (`phase5/run_phase5_proxy.py` @ `2e51fbb`, unchanged except its SRS path; local fixture Provider, no network) against the new binary | 30/30 PASS, `ok=True`, 123 s (§3.3) |
| `python3 zktls/third_party_licenses.py` | 496 packages, 261 distinct licence texts (incl. `zktls/licenses/`), 44 packages reviewed without a published text, 3 MPL-2.0 source links, 0 home paths in the output |
| `fetch-tlsn.sh` into an empty directory (scratch copy) | fetched into a temporary directory, verified, moved; second run: "already at … (clean)" |
| grep of the committed `zktls/` files for macOS home-directory paths, the owner's username, e-mail addresses, the private research directory name | 0 each |

The binary hash differs from the previous build (`610c7bca…e15f`) because the build paths embedded in it differ.

### 3.3 End-to-end and Router tests

| Check | Result |
|---|---|
| Private repository's proxy end-to-end script (not imported; run from a scratch copy with the new binary): proxy POST/GET prove → verify → decrypt, MPC control, the fixed failure phrases, mode mismatches, refusals before side effects, exact `capabilities` bytes | 30/30 PASS, `ok=True`, binary `fb330265…` |
| `npm run types` | OK |
| `tests/wire/private-x402.test.ts` with no `SUBETHA_ZKTLS_*` variables set (so the new defaults pick `zktls/`: binary, SRS, tlsn fixture CA) | 24 passed, 1 skipped (the "no lab" suite, which runs only when the binary is absent) |
| `npm test` (whole suite, same environment, run while a Codex review and a Rust build were running) | 4,888 passed, 8 failed, 33 skipped (212 files). Re-run of the 4 failing files alone: 198 passed, 3 failed. The 3 remaining failures are `tests/wire/guarded-transport.test.ts` T-A5/T-A6/T-A8, which need the loopback alias `127.0.0.2` (`cannot bind 127.0.0.2: EADDRNOTAVAIL (on macOS: sudo ifconfig lo0 alias 127.0.0.2 up; acceptance runs on Linux)`), not configured on this Mac; the other 5 (`diagnostics-sink` timing p99, `evm-testnets-e2e`, `evm-testnets-matrix`) passed when not under load. None of these files touches the changed code |
| Rebuild after the review fixes (`build.sh` now passes the flags through `CARGO_ENCODED_RUSTFLAGS`; the top crate cleaned and recompiled) | same sha256 `fb330265…c92e`, 0 home paths, `capabilities` unchanged |

## 4. Not done / remaining

- **Linux arm64 build from this layout: not verified.** The same sources were built on Linux arm64 for the demo host
  with a static libc++ recipe; that recipe is not part of `zktls/` yet.
- **Router configurations are not re-pinned.** Any deployment that switches to a binary built from `zktls/` must set
  `router.private.deliveryBin` / `deliveryBinSha256` to that file (and the Proof of Call demo host's
  `SUBETHA_ZKTLS_DELIVERY_BIN` to the same file); issued quotes then come back `quote_changed` once.
- No CI workflow or release binaries; the barretenberg static library download is still unchecked upstream
  (`BB_LIB_DIR` can point at a verified copy).

## 5. Review record

Independent review with the Codex CLI (`codex exec --sandbox read-only -m gpt-6-astra`), input: review prompt +
`git diff origin/main --stat` + the diff without `Cargo.lock` and the two circuit JSON files (their sha256s given).

| # | Date | Reviewer | Verdict | Findings and disposition |
|---|---|---|---|---|
| 1 | 2026-12-05 | `gpt-6-astra` (read-only) | **APPROVE WITH CHANGES** | MUST: commit the licence texts of the third-party Noir source embedded in the circuit JSON → `zktls/licenses/` (Noir `LICENSE-MIT`/`LICENSE-APACHE`; `noir-lang/sha256`: MIT declared at `v0.3.0`, Apache-2.0 `LICENSE` added later, both recorded), included by the generator. SHOULD (all applied): generator honours `license-file`, licence directories and repository-level notices, fails on an unreviewed package without a text, lists MPL-2.0 source URLs; `build.sh` uses `CARGO_ENCODED_RUSTFLAGS` (spaces, existing flags) and the README no longer claims coverage of native libraries; README subcommand rows corrected (`payer-keygen` writes the plaintext body for the Executor; `payer-finalize-order` writes the bearer header with mode 0644 → use a private directory; `verifier-serve` writes the record, `verifier-verify` writes `verify_result.json`); `fetch-tlsn.sh` fetches into a temporary directory and refuses any existing non-clean destination; `fetch-srs.sh` uses `mktemp` and a cleanup trap; the new `Cargo.toml` comment no longer names the private repository; `npm test` result filled in; `tlsn-utils` second revision and `rs-merkle` added to `THIRD_PARTY.md`. Not changed: existing lines of `docs/zktls-router-*.md` that already name the private repository (they are on `main` already; this change only appends) |
| 2 | 2026-12-05 | `gpt-6-astra` (read-only, readback of the fixes) | **APPROVE WITH CHANGES** (no MUST; the review-1 MUST confirmed addressed: the three texts are in the generated notices, the Noir texts match the upstream checkout, the sha256 text matches the named blob) | SHOULD (applied): `build.sh` flag conversion under bash 3.2 (whitespace-only `RUSTFLAGS`, multi-line flags, an explicitly empty `CARGO_ENCODED_RUSTFLAGS` now wins as in Cargo; checked with `/bin/bash` 3.2: no rebuild, same flags); reviewed exceptions keyed by exact `name version` instead of name prefixes; the generated file now carries `licenses/README.md` (sha256 v0.3.0 declares MIT, the Apache-2.0 text is from a later commit). NIT (applied): README table order; "remapping Rust source paths" instead of "no home paths". Not re-reviewed (no MUST) |

Raw prompts and outputs are kept outside the repository (`.claude_workflow/local/`, git-ignored).
