# Component sources

The versions of Rust dependencies are locked in Cargo.lock. Cargo.txt lists dependencies selected for the Windows x64 and Linux amd64 targets and the notices distributed in their crate archives. The license of the original project code is left to the project owner.

- Blood 0.0.26 compiler and runtime from https://github.com/anomalyco/blood/releases/tag/v0.0.26
- The Tree-sitter Blood grammar and scanner in vendor/blood/src were copied from https://github.com/anomalyco/tree-sitter-blood (main snapshot, 2026-12-29). The original license is included.
- https://github.com/tree-sitter/tree-sitter
- https://github.com/tree-sitter/tree-sitter-cpp
- https://github.com/tree-sitter/tree-sitter-python
- https://github.com/tree-sitter/tree-sitter-javascript
- https://github.com/tree-sitter/tree-sitter-typescript
- https://github.com/tree-sitter/tree-sitter-rust
- Microsoft.Web.WebView2 SDK 1.0.3650.58. The x64 WebView2Loader.dll included in the Windows release was checked against the NuGet archive. The runtime itself is not bundled.
- rust-analyzer standalone for Windows x64 and Linux amd64, release [2025-08-04](https://github.com/rust-lang/rust-analyzer/releases/tag/2025-08-04). MIT or Apache 2.0, see rust-analyzer-MIT.txt and rust-analyzer-APACHE.txt.
- [clangd 19.1.2](https://github.com/clangd/clangd/releases/tag/19.1.2) and its resource headers. Apache 2.0 with LLVM exceptions, see engines/native/LICENSE.TXT in the archive. Checksums of both downloads are pinned in scripts/package_windows.py and scripts/package_linux.py.
- Node.js 22.24.0 for Linux x64 from https://registry.npmjs.org/node-linux-x64. See engines/node-linux.LICENSE in the Linux package.
