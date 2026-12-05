# Notices for third-party source embedded in the compiled circuits

`noir/target/delivery.json` and `noir_request/target/request_binding.json` contain, in their `file_map`, source text
copied by the Noir compiler from two third-party sources. Their licence texts are kept here and are also included in
`THIRD_PARTY_LICENSES` by `../third_party_licenses.py`.

| File | Component | Origin of the text |
|---|---|---|
| `noir-LICENSE-MIT`, `noir-LICENSE-APACHE` | Noir standard library (`std/*.nr` entries), https://github.com/noir-lang/noir at `v1.0.0-beta.19` (`74d6be658e1ad252f87943292ba09bdd4da80bd4`); licensed MIT OR Apache-2.0 | `LICENSE-MIT` and `LICENSE-APACHE` at the root of that commit, unmodified |
| `linux/llvm-libcxx-LICENSE.TXT`, `linux/llvm-libcxxabi-LICENSE.TXT` | LLVM libc++ and libc++abi 20.1.8, statically linked into Linux builds only (not embedded in the circuits; `../fetch-libcxx.sh`, `../cc-libcxx.sh`); Apache-2.0 WITH LLVM-exception (the texts also carry LLVM's legacy University of Illinois/NCSA and MIT notices) | `libcxx/LICENSE.TXT` and `libcxxabi/LICENSE.TXT` of https://github.com/llvm/llvm-project at tag `llvmorg-20.1.8`, unmodified. `../third_party_licenses.py` includes them only when it runs on Linux |
| `noir-lang-sha256-LICENSE` | `noir-lang/sha256` library (`sha256.nr` entries), https://github.com/noir-lang/sha256 tag `v0.3.0` | The `v0.3.0` tag has no licence file; its `package.json` declares `"license": "MIT"`. The repository later added a `LICENSE` file (Apache-2.0, blob `fe72851a686f4c593101ddd986fd0391c643c8c1`, commit `50f5fda`, 2026-10-20); that file is copied here unmodified. Upstream publishes no copyright line for the MIT declaration; the standard MIT text is in `noir-LICENSE-MIT` and in `THIRD_PARTY_LICENSES` |
