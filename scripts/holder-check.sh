#!/usr/bin/env bash
# Compile-and-unit-test check for the Rust session holder (PA-289).
#
#   pnpm holder:check
#   REQUIRE_CARGO=1 pnpm holder:check   # fail instead of skipping when cargo is absent
#
# Mirrors scripts/helper-windows-check.sh: skips with exit 0 when cargo is not
# installed so test.sh keeps working on developer boxes without a Rust toolchain.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
holder_dir="${repo_root}/holder"

for d in "$HOME/.cargo/bin" /usr/local/cargo/bin; do
    if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then export PATH="$d:$PATH"; fi
done

if ! command -v cargo >/dev/null 2>&1; then
    if [[ "${REQUIRE_CARGO:-0}" == '1' ]]; then
        echo 'holder:check: cargo not found and REQUIRE_CARGO=1' >&2
        exit 1
    fi
    echo 'holder:check: cargo not found, skipping (install Rust or run inside rust:alpine to test pa-holder)'
    exit 0
fi

echo "==> $(cargo --version): testing pa-holder in ${holder_dir}"
(cd "$holder_dir" && cargo test)
