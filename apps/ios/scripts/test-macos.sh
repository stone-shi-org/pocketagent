#!/usr/bin/env bash
set -euo pipefail

# Generate PocketAgent.xcodeproj, build PocketAgentMac, run PocketAgentCoreMacTests
# via xcodebuild, and execute a lightweight bundle/entitlements smoke verification
# on macOS 14+ (mbp) (PA-417).
#
# Usage:
#   ./scripts/test-macos.sh                        # FreeDev: xcodegen + xcodebuild test + bundle smoke
#   ./scripts/test-macos.sh --config FreeRelease   # Build/test with FreeRelease configuration
#   ./scripts/test-macos.sh --filter MacCompanion  # Pass -only-testing filter to xcodebuild
#   ./scripts/test-macos.sh --skip-smoke           # Skip post-test .app bundle smoke checks
#   ./scripts/test-macos.sh --launch-smoke         # Also launch built .app briefly and verify it stays alive

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: test-macos.sh must run on macOS 14+ (mbp) with Xcode installed." >&2
  echo "Apple's SDK license restricts macOS Xcode builds to Apple hardware." >&2
  exit 1
fi

CONFIG="FreeDev"
RUN_SMOKE=1
RUN_LAUNCH_SMOKE=0
ONLY_TESTING=()
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG="${2:-}"
      case "$CONFIG" in
        FreeDev|FreeRelease) ;;
        *)
          echo "error: --config must be FreeDev or FreeRelease (got: $CONFIG)." >&2
          exit 1
          ;;
      esac
      shift 2
      ;;
    --filter)
      FILTER="${2:-}"
      if [[ -z "$FILTER" ]]; then
        echo "error: --filter requires a test identifier (e.g. PocketAgentCoreMacTests/MacPlatformSecurityTests)." >&2
        exit 1
      fi
      ONLY_TESTING+=("-only-testing:${FILTER}")
      shift 2
      ;;
    --skip-smoke)
      RUN_SMOKE=0
      shift
      ;;
    --launch-smoke)
      RUN_SMOKE=1
      RUN_LAUNCH_SMOKE=1
      shift
      ;;
    -h|--help)
      sed -n '3,14p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

for cmd in xcodegen xcodebuild plutil codesign; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' is not installed on this Mac." >&2
    exit 1
  fi
done

echo "==> Checking invariant: zero package.json files under apps/ios/"
PKG_FILES="$(find "${IOS_DIR}" -name package.json -print)"
if [[ -n "$PKG_FILES" ]]; then
  echo "error: unexpected package.json under apps/ios/:" >&2
  echo "$PKG_FILES" >&2
  exit 1
fi

DERIVED_DIR="${DERIVED_DATA_DIR:-${HOME}/Library/Caches/PocketAgent/macos-derived}"
REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

echo "==> Running xcodebuild test -scheme PocketAgentMac (${CONFIG}, ad-hoc signing, sha=${POCKETAGENT_GIT_SHA})"
XCODEBUILD_ARGS=(
  -project "${IOS_DIR}/PocketAgent.xcodeproj"
  -scheme PocketAgentMac
  -configuration "${CONFIG}"
  -destination "platform=macOS"
  -derivedDataPath "${DERIVED_DIR}"
  "CODE_SIGN_STYLE=Manual"
  "CODE_SIGN_IDENTITY=-"
  "CODE_SIGNING_REQUIRED=NO"
  "DEVELOPMENT_TEAM="
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}"
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}"
)
if [[ ${#ONLY_TESTING[@]} -gt 0 ]]; then
  XCODEBUILD_ARGS+=("${ONLY_TESTING[@]}")
fi

xcodebuild "${XCODEBUILD_ARGS[@]}" test

if [[ "$RUN_SMOKE" == "1" ]]; then
  BUILT_APP="${DERIVED_DIR}/Build/Products/${CONFIG}/PocketAgent.app"
  INFO_PLIST="${BUILT_APP}/Contents/Info.plist"
  echo "==> Running lightweight macOS bundle smoke checks: ${BUILT_APP}"

  if [[ ! -d "$BUILT_APP" ]]; then
    echo "error: built app bundle not found at ${BUILT_APP}" >&2
    exit 1
  fi
  if [[ ! -f "$INFO_PLIST" ]]; then
    echo "error: Info.plist missing at ${INFO_PLIST}" >&2
    exit 1
  fi

  plutil -lint "$INFO_PLIST" >/dev/null
  BUNDLE_ID="$(plutil -extract CFBundleIdentifier raw "$INFO_PLIST")"
  if [[ "$BUNDLE_ID" != "com.shifamily.pocketagent.macos" ]]; then
    echo "error: unexpected CFBundleIdentifier '${BUNDLE_ID}' (expected com.shifamily.pocketagent.macos)" >&2
    exit 1
  fi

  EXEC_NAME="$(plutil -extract CFBundleExecutable raw "$INFO_PLIST")"
  EXEC_PATH="${BUILT_APP}/Contents/MacOS/${EXEC_NAME}"
  if [[ ! -x "$EXEC_PATH" ]]; then
    echo "error: app executable missing or not executable at ${EXEC_PATH}" >&2
    exit 1
  fi

  for required_res in BridgeScript.js PrivacyInfo.xcprivacy; do
    if [[ ! -f "${BUILT_APP}/Contents/Resources/${required_res}" ]]; then
      echo "error: required resource missing: Contents/Resources/${required_res}" >&2
      exit 1
    fi
  done

  if ! plutil -extract NSBonjourServices raw "$INFO_PLIST" >/dev/null 2>&1; then
    echo "error: NSBonjourServices missing from Info.plist" >&2
    exit 1
  fi

  codesign --verify --deep --strict "$BUILT_APP"
  ENTITLEMENTS="$(codesign -d --entitlements - --xml "$BUILT_APP" 2>/dev/null || true)"
  for forbidden in \
    com.apple.security.app-sandbox \
    aps-environment \
    com.apple.developer.ubiquity-kvstore-identifier \
    com.apple.developer.icloud-container-identifiers \
    com.apple.security.application-groups \
    com.apple.developer.associated-domains; do
    if echo "$ENTITLEMENTS" | grep -q "$forbidden"; then
      echo "error: forbidden sandbox/paid entitlement present in PocketAgentMac: ${forbidden}" >&2
      exit 1
    fi
  done

  echo "==> Bundle smoke passed (id=${BUNDLE_ID}, exec=${EXEC_NAME}, zero paid/sandbox entitlements)"

  if [[ "$RUN_LAUNCH_SMOKE" == "1" ]]; then
    echo "==> Launching ${EXEC_PATH} for 2s smoke check"
    "$EXEC_PATH" >/dev/null 2>&1 &
    APP_PID=$!
    sleep 2
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      echo "error: PocketAgentMac exited prematurely during launch smoke check" >&2
      exit 1
    fi
    kill "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
    echo "==> Launch smoke passed"
  fi
fi

echo "==> All PocketAgentMac tests and checks passed."
