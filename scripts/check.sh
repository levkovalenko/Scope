#!/usr/bin/env bash
# Run from the repository root. Set CHROMIUM to reuse an existing headless shell.
set -euo pipefail
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
exe="${CARGO_TARGET_DIR:-target}/release/scope-map"
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo test --locked cancel_native_pass -- --ignored
cargo build --release --locked
python3 tests/verify.py "$exe"
python3 tests/branches.py "$exe"
python3 tests/remote.py "$exe"
python3 tests/semantic.py "$exe"
python3 tests/interop.py "$exe"
python3 tests/native.py "$exe"
python3 tests/cycles.py "$exe"
python3 tests/fixture.py "$tmp/invoice-audit"
"$exe" "$tmp/invoice-audit" --semantic --base main --html "$tmp/demo.html"
for suite in browser canvas workbench components threads background cycle_ui readability remote_ui workspaces; do
    python3 "tests/$suite.py" "$tmp/demo.html" ${CHROMIUM:+"$CHROMIUM"}
done
python3 tests/localhost.py "$exe" ${CHROMIUM:+"$CHROMIUM"}
