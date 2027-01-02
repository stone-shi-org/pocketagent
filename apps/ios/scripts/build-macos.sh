#!/usr/bin/env bash
set -euo pipefail

# Build the native macOS 14+ PocketAgent menu-bar & multi-window companion app
# (`com.shifamily.pocketagent.macos`, PA-364) locally on macOS (`mbp`).
#
# Zero paid Apple Developer account required:
# - Uses local Personal Team / Apple Development signing when available (or
#   `DEVELOPMENT_TEAM=<10-CHAR-ID>`), or falls back cleanly to ad-hoc signing
#   (`--ad-hoc` or when no signing identity is installed).
# - Strictly separate from `helpers/macos-desktop/` (headless MCP stdio helper).
#
# Optional env vars:
#   DEVELOPMENT_TEAM          10-char Apple Team ID (auto-detected if present)
#   DERIVED_DATA_DIR          build cache dir (defaults to ~/Library/Caches/PocketAgent/macos-derived)
#   POCKETAGENT_GIT_SHA       7-char git SHA override (defaults to git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME    UTC timestamp override (defaults to "YYYY-MM-DD HH:mm UTC")
#
# Usage:
#   ./scripts/build-macos.sh                     # FreeRelease (-O) -> apps/ios/build/macos/PocketAgent.app
#   ./scripts/build-macos.sh --config FreeDev    # Debug build
#   ./scripts/build-macos.sh --ad-hoc            # Force ad-hoc signing (zero Apple ID required)
#   ./scripts/build-macos.sh --test --open       # Run SwiftPM Core tests, build, and launch
#   ./scripts/build-macos.sh --install           # Copy built app to ~/Applications/PocketAgent.app
#   ./scripts/build-macos.sh --dmg               # Also package compressed .dmg (+ Applications symlink & SHA256SUMS.txt)
#   ./scripts/build-macos.sh --dmg-version 1.0   # Override version label used in DMG filename (default: package.json + build/sha)

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: build-macos.sh must run on macOS 14+ (mbp) with Xcode installed." >&2
  echo "Apple's SDK license restricts macOS Xcode builds to Apple hardware." >&2
  exit 1
fi

CONFIG="FreeRelease"
FORCE_ADHOC=0
RUN_TESTS=0
INSTALL_APP=0
OPEN_APP=0
BUILD_DMG=0
DMG_VERSION=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${IOS_DIR}/build/macos"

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
    --ad-hoc)
      FORCE_ADHOC=1
      shift
      ;;
    --output)
      OUT_DIR="${2:-}"
      if [[ -z "$OUT_DIR" ]]; then
        echo "error: --output requires a directory path." >&2
        exit 1
      fi
      shift 2
      ;;
    --test)
      RUN_TESTS=1
      shift
      ;;
    --install)
      INSTALL_APP=1
      shift
      ;;
    --open)
      OPEN_APP=1
      shift
      ;;
    --dmg)
      BUILD_DMG=1
      shift
      ;;
    --dmg-version)
      DMG_VERSION="${2:-}"
      if [[ -z "$DMG_VERSION" ]]; then
        echo "error: --dmg-version requires a version string." >&2
        exit 1
      fi
      shift 2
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

for cmd in xcodegen xcodebuild swift; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' is not installed on this Mac." >&2
    exit 1
  fi
done
if [[ "$BUILD_DMG" == "1" ]]; then
  for cmd in ditto hdiutil shasum; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "error: required command '$cmd' (for --dmg) is not installed on this Mac." >&2
      exit 1
    fi
  done
fi

if [[ "$RUN_TESTS" == "1" ]]; then
  echo "==> Running PocketAgentCoreTests via swift test (macOS)"
  (cd "${IOS_DIR}" && swift test --filter PocketAgentCoreTests)
fi

detect_single_team() {
  if ! command -v python3 >/dev/null 2>&1 || ! command -v security >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1; then
    return 0
  fi
  python3 - <<'PY'
import re, subprocess, sys

id_out = subprocess.run(
    ["security", "find-identity", "-v", "-p", "codesigning"],
    capture_output=True, text=True, check=False,
).stdout
valid_hashes = set(
    m.group(1).upper()
    for m in re.finditer(r'\b([0-9A-Fa-f]{40})\b\s+"Apple Development:', id_out)
)
if not valid_hashes:
    sys.exit(0)

pem_out = subprocess.run(
    ["security", "find-certificate", "-a", "-c", "Apple Development:", "-p"],
    capture_output=True, text=True, check=False,
).stdout
blocks = re.findall(
    r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
    pem_out, flags=re.S,
)

teams = set()
for pem in blocks:
    proc = subprocess.run(
        ["openssl", "x509", "-noout", "-fingerprint", "-sha1", "-subject", "-nameopt", "RFC2253"],
        input=pem, capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        continue
    out = proc.stdout
    fp_m = re.search(r"Fingerprint=([0-9A-Fa-f:]+)", out)
    if not fp_m:
        continue
    sha1 = fp_m.group(1).replace(":", "").upper()
    if sha1 not in valid_hashes:
        continue
    ou_m = re.search(r"(?:^|[,/=\s])OU=([A-Z0-9]{10})(?:$|[,/\s])", out, flags=re.M)
    if ou_m:
        teams.add(ou_m.group(1))

if len(teams) == 1:
    print(next(iter(teams)))
PY
}

TEAM_ID="${DEVELOPMENT_TEAM:-}"
SIGNING_ARGS=()
SIGNING_MODE=""

if [[ "$FORCE_ADHOC" == "1" ]]; then
  SIGNING_MODE="ad-hoc"
  SIGNING_ARGS=(
    "CODE_SIGN_STYLE=Manual"
    "CODE_SIGN_IDENTITY=-"
    "CODE_SIGNING_REQUIRED=NO"
    "DEVELOPMENT_TEAM="
  )
else
  if [[ -z "$TEAM_ID" ]]; then
    TEAM_ID="$(detect_single_team || true)"
  fi
  if [[ -n "$TEAM_ID" ]]; then
    if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
      echo "error: DEVELOPMENT_TEAM must be a 10-character alphanumeric ID (got: $TEAM_ID)." >&2
      exit 1
    fi
    SIGNING_MODE="Personal/Dev Team (${TEAM_ID})"
    SIGNING_ARGS=(
      -allowProvisioningUpdates
      "DEVELOPMENT_TEAM=${TEAM_ID}"
    )
  else
    SIGNING_MODE="ad-hoc (no local Apple Development Team ID detected)"
    SIGNING_ARGS=(
      "CODE_SIGN_STYLE=Manual"
      "CODE_SIGN_IDENTITY=-"
      "CODE_SIGNING_REQUIRED=NO"
      "DEVELOPMENT_TEAM="
    )
  fi
fi

DERIVED_DIR="${DERIVED_DATA_DIR:-${HOME}/Library/Caches/PocketAgent/macos-derived}"
REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

echo "==> Building PocketAgentMac (${CONFIG}, signing: ${SIGNING_MODE}, sha=${POCKETAGENT_GIT_SHA}, built=${POCKETAGENT_BUILD_TIME})"
xcodebuild \
  -project "${IOS_DIR}/PocketAgent.xcodeproj" \
  -scheme PocketAgentMac \
  -configuration "${CONFIG}" \
  -destination "platform=macOS" \
  -derivedDataPath "${DERIVED_DIR}" \
  "${SIGNING_ARGS[@]}" \
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}" \
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}" \
  build

BUILT_APP="${DERIVED_DIR}/Build/Products/${CONFIG}/PocketAgent.app"
if [[ ! -d "$BUILT_APP" ]]; then
  echo "error: expected built app not found at ${BUILT_APP}" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"
DEST_APP="${OUT_DIR}/PocketAgent.app"
rm -rf "${DEST_APP}"
cp -R "${BUILT_APP}" "${DEST_APP}"

echo "==> Built runnable macOS companion app:"
echo "    ${DEST_APP}"

if [[ "$BUILD_DMG" == "1" ]]; then
  if [[ -z "$DMG_VERSION" ]]; then
    PKG_VER=""
    if [[ -f "${REPO_ROOT}/package.json" ]]; then
      PKG_VER="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/package.json" | head -n 1 || true)"
    fi
    PKG_VER="${PKG_VER:-0.1.0}"
    if [[ -n "${bamboo_buildNumber:-}" ]]; then
      DMG_VERSION="${PKG_VER}-${bamboo_buildNumber}"
    elif [[ "${POCKETAGENT_GIT_SHA}" != "dev" ]]; then
      DMG_VERSION="${PKG_VER}-${POCKETAGENT_GIT_SHA}"
    else
      DMG_VERSION="${PKG_VER}"
    fi
  fi
  if [[ "$DMG_VERSION" == */* ]]; then
    echo "error: --dmg-version must not contain '/' (got: ${DMG_VERSION})." >&2
    exit 1
  fi
  SIGN_SUFFIX="adhoc"
  if [[ "$FORCE_ADHOC" == "0" && -n "$TEAM_ID" ]]; then
    SIGN_SUFFIX="dev"
  fi
  DMG_ARCH="$(uname -m)"
  DMG_NAME="PocketAgent-${DMG_VERSION}-macOS-${DMG_ARCH}-${SIGN_SUFFIX}.dmg"
  DMG_PATH="${OUT_DIR}/${DMG_NAME}"
  DMG_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/pa-macos-dmg.XXXXXX")"
  trap 'rm -rf "${DMG_STAGE:-}"' EXIT
  ditto "${DEST_APP}" "${DMG_STAGE}/PocketAgent.app"
  ln -s /Applications "${DMG_STAGE}/Applications"
  rm -f "${DMG_PATH}"
  echo "==> Creating compressed DMG: ${DMG_PATH}"
  hdiutil create \
    -volname "PocketAgent" \
    -srcfolder "${DMG_STAGE}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}"
  rm -rf "${DMG_STAGE}"
  trap - EXIT
  (cd "${OUT_DIR}" && shasum -a 256 "${DMG_NAME}" > "${DMG_NAME}.sha256" && shasum -a 256 "${DMG_NAME}" > SHA256SUMS.txt)
  echo "==> Packaged macOS DMG:"
  echo "    ${DMG_PATH}"
  echo "    ${DMG_PATH}.sha256"
fi

if [[ "$INSTALL_APP" == "1" ]]; then
  USER_APPS="${HOME}/Applications"
  mkdir -p "${USER_APPS}"
  rm -rf "${USER_APPS}/PocketAgent.app"
  cp -R "${DEST_APP}" "${USER_APPS}/PocketAgent.app"
  echo "==> Installed to ${USER_APPS}/PocketAgent.app"
  DEST_APP="${USER_APPS}/PocketAgent.app"
fi

if [[ "$OPEN_APP" == "1" ]]; then
  echo "==> Launching ${DEST_APP}"
  open "${DEST_APP}"
else
  echo "Run with: open \"${DEST_APP}\""
fi
