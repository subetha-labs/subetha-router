#!/usr/bin/env python3
"""Generate THIRD_PARTY_LICENSES for a `delivery` binary built from zktls/runner.

Reads the locked dependency graph with `cargo metadata --locked` (sources already fetched by a build) and, for each
package, collects its licence expression and licence/notice texts:
- the file named by the manifest's `license-file`, if any;
- LICENSE*, LICENCE*, COPYING*, NOTICE*, UNLICENSE* files and LICENSES/ directories in the crate directory;
- for git and path dependencies, the same files at the root of the repository checkout as well.
Then it adds the committed notices in zktls/licenses/ for components that do not come through Cargo (the Noir library
source and Noir standard library embedded in the compiled circuits).

A package for which no text is found must be listed in REVIEWED_WITHOUT_TEXT below with the reason; otherwise the
script exits with status 1 and names it. The graph includes build and dev dependencies for the host platform, so the
list is a superset of what is linked.

Usage: python3 zktls/third_party_licenses.py [--out PATH]   (default: zktls/runner/target/release/THIRD_PARTY_LICENSES)
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "runner")
COMMITTED = os.path.join(HERE, "licenses")
NAMES = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "UNLICENSE")
MPL = "MPL"

# Packages whose published source carries no licence text, reviewed by hand (see zktls/THIRD_PARTY.md), keyed by
# exact "name version" so that a dependency change cannot pass without a new review. The licence is the manifest
# expression or the upstream README statement; the standard text of that licence is included under other packages.
_MPZ = "tlsnotary/mpz2 @ 8f89783: README states MIT OR Apache-2.0; no licence file in the repository"
_TLSN = "tlsnotary/tlsn @ 5f67389: README states MIT OR Apache-2.0 for all crates; no licence file in the repository"
_TLSN_FIXTURE = _TLSN + "; test fixture"
REVIEWED_WITHOUT_TEXT = {
    **{f"{n} 0.1.0-alpha.6": _MPZ for n in (
        "matrix-transpose", "mpz-circuits", "mpz-circuits-core", "mpz-circuits-data", "mpz-cointoss",
        "mpz-cointoss-core", "mpz-common", "mpz-core", "mpz-fields", "mpz-garble", "mpz-garble-core", "mpz-hash",
        "mpz-ideal-vm", "mpz-memory-core", "mpz-ole", "mpz-ole-core", "mpz-ot", "mpz-ot-core",
        "mpz-share-conversion", "mpz-share-conversion-core", "mpz-vm-core", "mpz-zk", "mpz-zk-core")},
    **{f"{n} 0.1.0-alpha.16-pre": _TLSN for n in (
        "tlsn", "tlsn-attestation", "tlsn-cipher", "tlsn-core", "tlsn-deap", "tlsn-hmac-sha256",
        "tlsn-key-exchange", "tlsn-mpc-tls", "tlsn-tls-core")},
    **{f"{n} 0.0.0": _TLSN_FIXTURE for n in ("tls-server-fixture", "tlsn-server-fixture", "tlsn-server-fixture-certs")},
    "barretenberg-rs 4.2.0-aztecnr-rc.2": "crates.io package declares Apache-2.0 and ships no licence file",
    "binary-merge 0.1.2": "crates.io package declares its licence in the manifest and ships no licence file",
    "codespan 0.11.1": "crates.io package declares Apache-2.0 and ships no licence file",
    "codespan-reporting 0.11.1": "crates.io package declares Apache-2.0 and ships no licence file",
    "inplace-vec-builder 0.1.1": "crates.io package declares its licence in the manifest and ships no licence file",
    "jsonrpsee 0.25.1": "crates.io package declares MIT and ships no licence file",
    "jsonrpsee-core 0.25.1": "crates.io package declares MIT and ships no licence file",
    "jsonrpsee-types 0.25.1": "crates.io package declares MIT and ships no licence file",
    "vec-collections 0.4.3": "crates.io package declares its licence in the manifest and ships no licence file",
}

NON_CARGO = """Components not delivered through Cargo
--------------------------------------
- Barretenberg static library (libbb-external.a), Apache-2.0, https://github.com/AztecProtocol/aztec-packages
  (release v4.2.0-aztecnr-rc.2), downloaded by the build script of the `barretenberg-rs` crate and statically
  linked. The crate ships no licence file; the Apache-2.0 text appears below (under other Apache-2.0 packages).
- noir-lang/sha256 v0.3.0, https://github.com/noir-lang/sha256: Noir library whose source is embedded in both
  compiled circuits (and so in the binary). Texts: zktls/licenses/ (included below).
- Noir standard library (std/*.nr), part of https://github.com/noir-lang/noir v1.0.0-beta.19, MIT OR Apache-2.0,
  embedded in both compiled circuits. Texts: zktls/licenses/ (included below).
- Aztec Ignition SRS (bn254_g1.dat): data, not part of the binary; fetched separately by zktls/fetch-srs.sh.
{linux}
Source code: every crates.io package below is available at
https://crates.io/api/v1/crates/<name>/<version>/download ; git packages at the repository and revision shown.
"""


NON_CARGO_LINUX = """- LLVM libc++ and libc++abi 20.1.8 (libc++.a, libc++abi.a), Apache-2.0 WITH LLVM-exception (the texts below
  also carry the legacy University of Illinois/NCSA and MIT notices that LLVM retains for older contributions),
  https://github.com/llvm/llvm-project (tag llvmorg-20.1.8),
  taken from the release archive LLVM-20.1.8-Linux-ARM64.tar.xz by zktls/fetch-libcxx.sh and statically linked into
  Linux builds. Texts: zktls/licenses/linux/ (included below).
"""


def run_metadata():
    host = None
    out = subprocess.run(["rustc", "-vV"], cwd=RUNNER, check=True, capture_output=True, text=True).stdout
    for line in out.splitlines():
        if line.startswith("host: "):
            host = line.split(" ", 1)[1].strip()
    args = ["cargo", "metadata", "--format-version", "1", "--locked"]
    if host:
        args += ["--filter-platform", host]
    meta = subprocess.run(args, cwd=RUNNER, check=True, capture_output=True, text=True).stdout
    return json.loads(meta), host


def licence_files(directory):
    found = []
    try:
        entries = sorted(os.listdir(directory))
    except OSError:
        return found
    for entry in entries:
        path = os.path.join(directory, entry)
        upper = entry.upper()
        if os.path.isfile(path) and upper.startswith(NAMES):
            found.append(path)
        elif os.path.isdir(path) and upper in ("LICENSES", "LICENCES"):
            found.extend(os.path.join(path, f) for f in sorted(os.listdir(path)) if os.path.isfile(os.path.join(path, f)))
    return found


def repo_root(start):
    d = start
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent


def reviewed(name, version):
    return REVIEWED_WITHOUT_TEXT.get(f"{name} {version}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(RUNNER, "target", "release", "THIRD_PARTY_LICENSES"))
    a = parser.parse_args()

    meta, host = run_metadata()
    own = set(meta.get("workspace_members", []))
    packages = sorted((p for p in meta["packages"] if p["id"] not in own), key=lambda p: (p["name"], p["version"]))

    texts = {}  # sha256 -> (text, [labels])

    def add_text(path, label):
        with open(path, "rb") as fh:
            text = fh.read().decode("utf-8", errors="replace").strip()
        digest = hashlib.sha256(text.encode()).hexdigest()
        texts.setdefault(digest, (text, []))[1].append(f"{label} ({os.path.basename(path)})")

    rows, without, unreviewed, mpl = [], [], [], []
    for p in packages:
        label = f"{p['name']} {p['version']}"
        crate_dir = os.path.dirname(p["manifest_path"])
        files = []
        if p.get("license_file"):
            lf = os.path.join(crate_dir, p["license_file"])
            if os.path.isfile(lf):
                files.append(lf)
        files += [f for f in licence_files(crate_dir) if f not in files]
        source = p.get("source")
        if source is None or source.startswith("git+"):
            root = repo_root(crate_dir)
            if root and root != crate_dir:
                files += [f for f in licence_files(root) if f not in files]
        source_text = source.split("#")[0] if source else "path (zktls/third_party/tlsn, fetched by fetch-tlsn.sh)"
        lic = p.get("license") or "(no licence field)"
        rows.append((label, lic, source_text))
        if lic != "(no licence field)" and MPL in lic:
            mpl.append(p)
        if not files:
            reason = reviewed(p["name"], p["version"])
            (without if reason else unreviewed).append((label, reason))
        for f in files:
            add_text(f, label)

    linux = bool(host) and "linux" in host
    for f in sorted(os.listdir(COMMITTED)):
        if f.endswith(".md") or not os.path.isfile(os.path.join(COMMITTED, f)):
            continue
        add_text(os.path.join(COMMITTED, f), "zktls/licenses")
    if linux:  # libc++/libc++abi are linked only into Linux builds (build.sh, cc-libcxx.sh)
        linux_dir = os.path.join(COMMITTED, "linux")
        for f in sorted(os.listdir(linux_dir)):
            add_text(os.path.join(linux_dir, f), "zktls/licenses/linux")

    if unreviewed:
        for label, _ in unreviewed:
            print(f"error: no licence text found and not reviewed: {label} (add it to REVIEWED_WITHOUT_TEXT)", file=sys.stderr)
        return 1

    out = []
    out.append("THIRD-PARTY LICENSES for the SubEtha zkTLS `delivery` binary")
    out.append("=" * 62)
    out.append(f"Generated by zktls/third_party_licenses.py from zktls/runner/Cargo.lock (platform: {host}).")
    out.append("The SubEtha code itself is MIT (LICENSE at the repository root).")
    out.append("")
    out.append(NON_CARGO.replace("{linux}", NON_CARGO_LINUX if linux else ""))
    with open(os.path.join(COMMITTED, "README.md"), encoding="utf-8") as fh:
        out.append("Provenance of zktls/licenses/ (Noir source embedded in the circuits)")
        out.append("-" * 68)
        out.append(fh.read().strip())
        out.append("")
    if mpl:
        out.append("MPL-2.0 packages (used unmodified; source form available under MPL-2.0 section 3.2 at):")
        for p in mpl:
            out.append(f"- {p['name']} {p['version']}: https://crates.io/api/v1/crates/{p['name']}/{p['version']}/download")
        out.append("")
    out.append(f"Cargo packages ({len(rows)})")
    out.append("-" * 20)
    for label, lic, source in rows:
        out.append(f"- {label}: {lic} [{source}]")
    out.append("")
    if without:
        out.append("Packages whose published source carries no licence text (reviewed; the licence is the expression")
        out.append("above or the upstream statement given here; no copyright notice is published by upstream):")
        for label, reason in without:
            out.append(f"- {label}: {reason}")
        out.append("")
    out.append(f"Licence and notice texts ({len(texts)} distinct)")
    out.append("-" * 40)
    for digest in sorted(texts, key=lambda d: sorted(texts[d][1])[0]):
        text, users = texts[digest]
        out.append("")
        out.append("=" * 78)
        out.append("Used by: " + ", ".join(sorted(users)))
        out.append("=" * 78)
        out.append(text)
    out.append("")

    # Never write the build machine's home directory into the file.
    body = "\n".join(out).replace(os.path.expanduser("~"), "~")
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as fh:
        fh.write(body)
    print(f"wrote {a.out}: {len(rows)} packages, {len(texts)} distinct texts, {len(without)} reviewed without a text")
    return 0


if __name__ == "__main__":
    sys.exit(main())
