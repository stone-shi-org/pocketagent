#!/usr/bin/env bash
set -euo pipefail

# Build an unsigned iOS / iPadOS `.ipa` on macOS (`mbp`) for sideloading via
# SideStore or AltStore (no paid Apple Developer account or signing identity
# required — SideStore/AltStore re-signs the `.ipa` on-device with your free
# Apple ID and assigns your Personal Team bundle ID).
#
# Defaults to `FreeRelease` (`PocketAgentFreeRelease` scheme: optimized `-O`
# wholemodule build with zero paid entitlements, zero app extensions, and zero
# watch app — consumes only 1 App ID on a free Apple ID).
#
# Optional env vars:
#   DERIVED_DATA_DIR          build cache dir (defaults to ~/Library/Caches/PocketAgent/ios-ipa-derived)
#   POCKETAGENT_GIT_SHA       7-char git SHA override (defaults to git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME    UTC timestamp override (defaults to "YYYY-MM-DD HH:mm UTC")
#   bamboo_buildNumber        used automatically for version suffix and CFBundleVersion if unset
#
# Usage:
#   ./scripts/build-ios-ipa.sh                     # FreeRelease -> apps/ios/build/ios/PocketAgent-<ver>-iOS-unsigned.ipa
#   ./scripts/build-ios-ipa.sh --test              # also run SwiftPM PocketAgentCoreTests (macOS) first
#   ./scripts/build-ios-ipa.sh --config FreeDev    # debug build
#   ./scripts/build-ios-ipa.sh --version 0.1.0-42  # override version label in IPA filename
#   ./scripts/build-ios-ipa.sh --build-number 42   # stamp CFBundleVersion inside packaged Info.plist
#   ./scripts/build-ios-ipa.sh --bundle-id <id>    # override PRODUCT_BUNDLE_IDENTIFIER
#   ./scripts/build-ios-ipa.sh --output <dir>      # override output directory

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: build-ios-ipa.sh must run on macOS (mbp) with Xcode installed." >&2
  echo "Apple's SDK license restricts iOS Xcode builds to Apple hardware." >&2
  exit 1
fi

CONFIG="FreeRelease"
RUN_TESTS=0
IPA_VERSION=""
BUILD_NUMBER=""
BUNDLE_ID_OVERRIDE=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${IOS_DIR}/build/ios"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG="${2:-}"
      case "$CONFIG" in
        FreeRelease|FreeDev) ;;
        *)
          echo "error: --config must be FreeRelease or FreeDev (got: $CONFIG)." >&2
          exit 1
          ;;
      esac
      shift 2
      ;;
    --output)
      OUT_DIR="${2:-}"
      if [[ -z "$OUT_DIR" ]]; then
        echo "error: --output requires a directory path." >&2
        exit 1
      fi
      shift 2
      ;;
    --version)
      IPA_VERSION="${2:-}"
      if [[ -z "$IPA_VERSION" ]]; then
        echo "error: --version requires a version string." >&2
        exit 1
      fi
      shift 2
      ;;
    --build-number)
      BUILD_NUMBER="${2:-}"
      if [[ -z "$BUILD_NUMBER" ]]; then
        echo "error: --build-number requires a positive integer." >&2
        exit 1
      fi
      shift 2
      ;;
    --bundle-id)
      BUNDLE_ID_OVERRIDE="${2:-}"
      if [[ -z "$BUNDLE_ID_OVERRIDE" ]]; then
        echo "error: --bundle-id requires a reverse-DNS bundle identifier." >&2
        exit 1
      fi
      shift 2
      ;;
    --test)
      RUN_TESTS=1
      shift
      ;;
    -h|--help)
      sed -n '3,24p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

REQUIRED_CMDS=(xcodegen xcodebuild ditto plutil shasum)
if [[ "$RUN_TESTS" == "1" ]]; then
  REQUIRED_CMDS+=(swift)
fi
for cmd in "${REQUIRED_CMDS[@]}"; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' is not installed on this Mac." >&2
    exit 1
  fi
done

if [[ -z "$BUILD_NUMBER" && "${bamboo_buildNumber:-}" =~ ^[0-9]+$ ]]; then
  BUILD_NUMBER="${bamboo_buildNumber}"
fi
if [[ -n "$BUILD_NUMBER" && ! "$BUILD_NUMBER" =~ ^[0-9]+$ ]]; then
  echo "error: --build-number must be digits only (got: $BUILD_NUMBER)." >&2
  exit 1
fi

REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

PKG_VER=""
if [[ -f "${REPO_ROOT}/package.json" ]]; then
  PKG_VER="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/package.json" | head -n 1 || true)"
fi
PKG_VER="${PKG_VER:-0.1.0}"

if [[ -z "$IPA_VERSION" ]]; then
  if [[ -n "${bamboo_buildNumber:-}" ]]; then
    IPA_VERSION="${PKG_VER}-${bamboo_buildNumber}"
  elif [[ "${POCKETAGENT_GIT_SHA}" != "dev" ]]; then
    IPA_VERSION="${PKG_VER}-${POCKETAGENT_GIT_SHA}"
  else
    IPA_VERSION="${PKG_VER}"
  fi
fi
if [[ "$IPA_VERSION" == */* ]]; then
  echo "error: --version must not contain '/' (got: ${IPA_VERSION})." >&2
  exit 1
fi

if [[ "$RUN_TESTS" == "1" ]]; then
  echo "==> Running PocketAgentCoreTests via swift test (macOS host)"
  (cd "${IOS_DIR}" && swift test --filter PocketAgentCoreTests)
fi

case "$CONFIG" in
  FreeRelease) SCHEME="PocketAgentFreeRelease" ;;
  FreeDev)     SCHEME="PocketAgent" ;;
esac

DERIVED_DIR="${DERIVED_DATA_DIR:-${HOME}/Library/Caches/PocketAgent/ios-ipa-derived}"
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pa-ios-ipa.XXXXXX")"
trap 'rm -rf "${STAGE_DIR:-}"' EXIT
ARCHIVE_PATH="${STAGE_DIR}/PocketAgent.xcarchive"

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

EXTRA_BUILD_ARGS=(
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}"
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}"
)
if [[ -n "$BUNDLE_ID_OVERRIDE" ]]; then
  EXTRA_BUILD_ARGS+=("PRODUCT_BUNDLE_IDENTIFIER=${BUNDLE_ID_OVERRIDE}")
fi

echo "==> Archiving ${SCHEME} (${CONFIG}, generic/platform=iOS, unsigned, sha=${POCKETAGENT_GIT_SHA}, built=${POCKETAGENT_BUILD_TIME})"
xcodebuild archive \
  -project "${IOS_DIR}/PocketAgent.xcodeproj" \
  -scheme "${SCHEME}" \
  -configuration "${CONFIG}" \
  -destination "generic/platform=iOS" \
  -derivedDataPath "${DERIVED_DIR}" \
  -archivePath "${ARCHIVE_PATH}" \
  CODE_SIGN_STYLE=Manual \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  DEVELOPMENT_TEAM="" \
  ${EXTRA_BUILD_ARGS[@]+"${EXTRA_BUILD_ARGS[@]}"}

BUILT_APP="${ARCHIVE_PATH}/Products/Applications/PocketAgent.app"
if [[ ! -d "$BUILT_APP" ]]; then
  echo "error: expected archived app not found at ${BUILT_APP}" >&2
  exit 1
fi

PAYLOAD_DIR="${STAGE_DIR}/Payload"
STAGED_APP="${PAYLOAD_DIR}/PocketAgent.app"
mkdir -p "${PAYLOAD_DIR}"
ditto "${BUILT_APP}" "${STAGED_APP}"

# Strip any stray signature/provisioning artifacts so SideStore/AltStore can
# re-sign cleanly with the user's Apple ID.
rm -rf "${STAGED_APP}/_CodeSignature" "${STAGED_APP}/embedded.mobileprovision"
if [[ -d "${STAGED_APP}/Frameworks" ]]; then
  find "${STAGED_APP}/Frameworks" -maxdepth 2 -name "_CodeSignature" -type d -exec rm -rf {} +
fi

INFO_PLIST="${STAGED_APP}/Info.plist"
if [[ -f "${INFO_PLIST}" ]]; then
  if [[ "$PKG_VER" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
    plutil -replace CFBundleShortVersionString -string "${PKG_VER}" "${INFO_PLIST}"
  fi
  if [[ -n "$BUILD_NUMBER" ]]; then
    plutil -replace CFBundleVersion -string "${BUILD_NUMBER}" "${INFO_PLIST}"
  fi
  plutil -replace PocketAgentGitSha -string "${POCKETAGENT_GIT_SHA}" "${INFO_PLIST}"
  plutil -replace PocketAgentBuildTime -string "${POCKETAGENT_BUILD_TIME}" "${INFO_PLIST}"
fi

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"
IPA_NAME="PocketAgent-${IPA_VERSION}-iOS-unsigned.ipa"
IPA_PATH="${OUT_DIR}/${IPA_NAME}"
rm -f "${IPA_PATH}" "${IPA_PATH}.sha256"

echo "==> Packaging unsigned IPA: ${IPA_PATH}"
(cd "${STAGE_DIR}" && ditto -c -k --norsrc --keepParent Payload "${IPA_PATH}")

if [[ ! -s "${IPA_PATH}" ]]; then
  echo "error: failed to create ${IPA_PATH}" >&2
  exit 1
fi
if command -v unzip >/dev/null 2>&1; then
  unzip -Z1 "${IPA_PATH}" > "${STAGE_DIR}/ipa-files.txt"
  if ! grep -qx "Payload/PocketAgent.app/Info.plist" "${STAGE_DIR}/ipa-files.txt"; then
    echo "error: ${IPA_PATH} is missing Payload/PocketAgent.app/Info.plist" >&2
    exit 1
  fi
fi

(cd "${OUT_DIR}" && shasum -a 256 "${IPA_NAME}" > "${IPA_NAME}.sha256" && shasum -a 256 "${IPA_NAME}" > SHA256SUMS.txt)

echo "==> Packaged unsigned iOS IPA (install via SideStore or AltStore):"
echo "    ${IPA_PATH}"
echo "    ${IPA_PATH}.sha256"
