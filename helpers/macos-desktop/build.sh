#!/usr/bin/env bash
# Build and code-sign the universal macOS desktop helper (PA-279).
#
# Output binary:
#   helpers/macos-desktop/dist/pocketagent-desktop-helper
#
# Environment variables:
#   POCKETAGENT_CODESIGN_IDENTITY
#       Code-signing identity from `security find-identity -v -p codesigning`
#       (for example, a Developer ID Application cert or a stable local
#       Keychain code-signing certificate).
#       Note on macOS TCC attribution: while the helper runs as a stdio child
#       of `node` under the PocketAgent LaunchAgent, macOS attributes Screen
#       Recording and Accessibility permissions to the responsible parent
#       `node` executable (not this helper binary). Using a stable signing
#       identity is still recommended for hardened-runtime verification and
#       forward compatibility with a standalone `.app` bundle; if unset, this
#       script falls back to ad-hoc signing (`-`) with a warning.
#
#   POCKETAGENT_CODESIGN_TIMESTAMP=1
#       Pass `--timestamp` to `codesign` (recommended for Apple Developer ID
#       certificates; omit for local self-signed Keychain certificates).
#
# Usage:
#   helpers/macos-desktop/build.sh [--skip-tests]

set -euo pipefail

BUNDLE_ID="com.pocketagent.desktophelper"
BINARY_NAME="pocketagent-desktop-helper"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
INFO_PLIST="$SCRIPT_DIR/Info.plist"
DIST_DIR="$SCRIPT_DIR/dist"
OUTPUT_BIN="$DIST_DIR/$BINARY_NAME"

SKIP_TESTS=0
for arg in "$@"; do
  case "$arg" in
    --skip-tests) SKIP_TESTS=1 ;;
    -h|--help)
      sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$arg" >&2
      exit 2
      ;;
  esac
done

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == "Darwin" ]] || die "helpers/macos-desktop/build.sh must be run on macOS."
command -v swift >/dev/null 2>&1 || die "swift toolchain not found. Install Xcode or Command Line Tools (xcode-select --install)."
command -v lipo >/dev/null 2>&1 || die "lipo not found. Install Xcode Command Line Tools."
command -v codesign >/dev/null 2>&1 || die "codesign not found."
[[ -f "$INFO_PLIST" ]] || die "Missing Info.plist at $INFO_PLIST"

printf 'Using Swift: %s\n' "$(swift --version | head -n 1)"

if [[ "$SKIP_TESTS" == 0 ]]; then
  printf 'Running Swift unit tests...\n'
  swift test --package-path "$SCRIPT_DIR"
fi

# Embed Info.plist into __TEXT,__info_plist so macOS TCC associates permissions
# with CFBundleIdentifier = com.pocketagent.desktophelper on the Mach-O binary.
LINKER_FLAGS=(
  -Xlinker -sectcreate
  -Xlinker __TEXT
  -Xlinker __info_plist
  -Xlinker "$INFO_PLIST"
)

# Each slice gets its own --scratch-path: newer SwiftPM (Swift 6.4 / Xcode 27)
# writes every --triple build into the same .build/out/Products/Release, so the
# second slice overwrote the first and lipo was handed x86_64 twice.
ARM64_SCRATCH="$SCRIPT_DIR/.build/arm64"
X86_64_SCRATCH="$SCRIPT_DIR/.build/x86_64"

printf 'Building release arm64 slice...\n'
swift build \
  --package-path "$SCRIPT_DIR" \
  --scratch-path "$ARM64_SCRATCH" \
  -c release \
  --triple arm64-apple-macosx \
  "${LINKER_FLAGS[@]}"

printf 'Building release x86_64 slice...\n'
swift build \
  --package-path "$SCRIPT_DIR" \
  --scratch-path "$X86_64_SCRATCH" \
  -c release \
  --triple x86_64-apple-macosx \
  "${LINKER_FLAGS[@]}"

ARM64_BIN="$(swift build --package-path "$SCRIPT_DIR" --scratch-path "$ARM64_SCRATCH" -c release --triple arm64-apple-macosx --show-bin-path)/$BINARY_NAME"
X86_64_BIN="$(swift build --package-path "$SCRIPT_DIR" --scratch-path "$X86_64_SCRATCH" -c release --triple x86_64-apple-macosx --show-bin-path)/$BINARY_NAME"

[[ -x "$ARM64_BIN" ]] || die "Expected arm64 binary not found at $ARM64_BIN"
[[ -x "$X86_64_BIN" ]] || die "Expected x86_64 binary not found at $X86_64_BIN"

mkdir -p "$DIST_DIR"
rm -f "$OUTPUT_BIN"

printf 'Combining universal binary with lipo...\n'
lipo -create "$ARM64_BIN" "$X86_64_BIN" -output "$OUTPUT_BIN"
chmod 755 "$OUTPUT_BIN"

IDENTITY="${POCKETAGENT_CODESIGN_IDENTITY:-}"
SIGN_ARGS=(
  --force
  --options runtime
  --identifier "$BUNDLE_ID"
)

if [[ -n "$IDENTITY" ]]; then
  if [[ "${POCKETAGENT_CODESIGN_TIMESTAMP:-0}" == "1" ]]; then
    SIGN_ARGS+=(--timestamp)
  fi
  printf 'Signing %s with identity "%s" (bundle id: %s, hardened runtime)...\n' \
    "$OUTPUT_BIN" "$IDENTITY" "$BUNDLE_ID"
  codesign "${SIGN_ARGS[@]}" --sign "$IDENTITY" "$OUTPUT_BIN"
else
  cat >&2 <<'WARN'
================================================================================
WARNING: POCKETAGENT_CODESIGN_IDENTITY is not set — falling back to AD-HOC signing!

An ad-hoc signature (`--sign -`) changes its cdhash on EVERY rebuild. If the
helper is ever launched as its own responsible process (e.g. a future `.app`
bundle), an ad-hoc signature will lose TCC grants on every rebuild.

NOTE (current stdio-child process model): while PocketAgent spawns this helper
directly from `node` under the LaunchAgent, macOS evaluates Screen Recording
and Accessibility TCC permissions against the responsible parent `node` binary
(not `pocketagent-desktop-helper`).

To sign with a stable certificate in Keychain Access (or an Apple Developer ID
Application cert), re-run with:

  POCKETAGENT_CODESIGN_IDENTITY="Your Certificate Name" helpers/macos-desktop/build.sh
================================================================================
WARN
  codesign "${SIGN_ARGS[@]}" --sign - "$OUTPUT_BIN"
fi

printf 'Verifying signature and architectures...\n'
codesign --verify --strict --verbose=2 "$OUTPUT_BIN"
lipo -info "$OUTPUT_BIN"

printf 'Built and signed %s\n' "$OUTPUT_BIN"
