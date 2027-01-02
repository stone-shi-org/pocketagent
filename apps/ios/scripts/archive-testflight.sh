#!/usr/bin/env bash
set -euo pipefail

# Repeatable macOS-only (mbp) PaidRelease archive & TestFlight export workflow.
#
# IMPORTANT: All real-device signing, TestFlight uploads, and App Store archives
# MUST run on Apple hardware (macOS / mbp) using Xcode. Never use `x86sim dev_ship`
# or Linux toolchains for distribution builds.
#
# Required env vars:
#   DEVELOPMENT_TEAM          10-character Apple Developer Team ID (never committed)
#
# Optional env vars:
#   MARKETING_VERSION         e.g. 1.0.0 (defaults to project.yml's 0.1.0)
#   CURRENT_PROJECT_VERSION   integer build number (defaults to UTC YYYYMMDDHHMM)
#   POCKETAGENT_GIT_SHA       7-char git SHA override (defaults to git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME    UTC timestamp override (defaults to "YYYY-MM-DD HH:mm UTC")
#   APNS_RELAY_URL            optional public https:// stateless APNs relay URL
#   ARCHIVE_DIR               output directory (defaults to apps/ios/build)
#   ASC_API_KEY_PATH          path to AuthKey_<ID>.p8 (for headless --upload)
#   ASC_API_KEY_ID            App Store Connect API Key ID (for headless --upload)
#   ASC_API_ISSUER_ID         App Store Connect Issuer UUID (for headless --upload)
#
# Usage:
#   DEVELOPMENT_TEAM=ABCDE12345 ./scripts/archive-testflight.sh
#   DEVELOPMENT_TEAM=ABCDE12345 ./scripts/archive-testflight.sh --upload

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: archive-testflight.sh must run on macOS (mbp) with Xcode installed." >&2
  echo "Apple's SDK license restricts signing and TestFlight/App Store uploads to Apple hardware." >&2
  echo "Do NOT use x86sim dev_ship or pass accept_risk on Linux." >&2
  exit 1
fi

UPLOAD=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --upload)
      UPLOAD=1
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

for cmd in xcodegen xcodebuild plutil; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' is not installed on this Mac." >&2
    exit 1
  fi
done

TEAM_ID="${DEVELOPMENT_TEAM:-}"
if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "error: DEVELOPMENT_TEAM must be set to a valid 10-character Apple Developer Team ID." >&2
  echo "Example: DEVELOPMENT_TEAM=ABCDE12345 $0" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${ARCHIVE_DIR:-${IOS_DIR}/build}"
BUILD_NUMBER="${CURRENT_PROJECT_VERSION:-$(date -u +%Y%m%d%H%M)}"
ARCHIVE_PATH="${OUT_DIR}/PocketAgent.xcarchive"
EXPORT_PATH="${OUT_DIR}/export"
EXPORT_OPTIONS_PATH="${OUT_DIR}/ExportOptions-TestFlight.plist"
TEMPLATE_PATH="${IOS_DIR}/Resources/ExportOptions-TestFlight.plist.template"

if [[ ! -f "$TEMPLATE_PATH" ]]; then
  echo "error: missing template: $TEMPLATE_PATH" >&2
  exit 1
fi

if [[ ! "$BUILD_NUMBER" =~ ^[0-9]+$ ]]; then
  echo "error: CURRENT_PROJECT_VERSION must be a positive integer (got: $BUILD_NUMBER)." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
rm -rf "$ARCHIVE_PATH" "$EXPORT_PATH"

REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

AUTH_ARGS=(-allowProvisioningUpdates)
if [[ -n "${ASC_API_KEY_PATH:-}" || -n "${ASC_API_KEY_ID:-}" || -n "${ASC_API_ISSUER_ID:-}" ]]; then
  if [[ -z "${ASC_API_KEY_PATH:-}" || -z "${ASC_API_KEY_ID:-}" || -z "${ASC_API_ISSUER_ID:-}" ]]; then
    echo "error: ASC_API_KEY_PATH, ASC_API_KEY_ID, and ASC_API_ISSUER_ID must all be set together." >&2
    exit 1
  fi
  if [[ ! -f "${ASC_API_KEY_PATH}" ]]; then
    echo "error: ASC_API_KEY_PATH does not exist: ${ASC_API_KEY_PATH}" >&2
    exit 1
  fi
  AUTH_ARGS+=(
    -authenticationKeyPath "${ASC_API_KEY_PATH}"
    -authenticationKeyID "${ASC_API_KEY_ID}"
    -authenticationKeyIssuerID "${ASC_API_ISSUER_ID}"
  )
fi

EXTRA_SETTINGS=(
  "DEVELOPMENT_TEAM=${TEAM_ID}"
  "CURRENT_PROJECT_VERSION=${BUILD_NUMBER}"
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}"
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}"
)
if [[ -n "${MARKETING_VERSION:-}" ]]; then
  EXTRA_SETTINGS+=("MARKETING_VERSION=${MARKETING_VERSION}")
fi

echo "==> Archiving PocketAgentPaid (PaidRelease, build ${BUILD_NUMBER}, sha=${POCKETAGENT_GIT_SHA}, built=${POCKETAGENT_BUILD_TIME})"
xcodebuild archive \
  -project "${IOS_DIR}/PocketAgent.xcodeproj" \
  -scheme PocketAgentPaid \
  -configuration PaidRelease \
  -destination "generic/platform=iOS" \
  -archivePath "${ARCHIVE_PATH}" \
  "${AUTH_ARGS[@]}" \
  "${EXTRA_SETTINGS[@]}"

if [[ -n "${APNS_RELAY_URL:-}" ]]; then
  if [[ ! "${APNS_RELAY_URL}" =~ ^https:// ]]; then
    echo "error: APNS_RELAY_URL must start with https://" >&2
    exit 1
  fi
  echo "==> Embedding PocketAgentAPNsRelayURL into archived Info.plist"
  plutil -replace PocketAgentAPNsRelayURL -string "${APNS_RELAY_URL}" \
    "${ARCHIVE_PATH}/Products/Applications/PocketAgent.app/Info.plist"
fi

EXPORT_DEST="export"
if [[ "$UPLOAD" -eq 1 ]]; then
  EXPORT_DEST="upload"
fi

sed \
  -e "s/__APPLE_TEAM_ID__/${TEAM_ID}/g" \
  -e "s/__EXPORT_DESTINATION__/${EXPORT_DEST}/g" \
  "${TEMPLATE_PATH}" > "${EXPORT_OPTIONS_PATH}"

if [[ "$UPLOAD" -eq 1 ]]; then
  echo "==> Exporting & uploading archive directly to App Store Connect / TestFlight"
else
  echo "==> Exporting signed IPA to ${EXPORT_PATH} (no upload)"
fi

xcodebuild -exportArchive \
  -archivePath "${ARCHIVE_PATH}" \
  -exportOptionsPlist "${EXPORT_OPTIONS_PATH}" \
  -exportPath "${EXPORT_PATH}" \
  "${AUTH_ARGS[@]}"

if [[ "$UPLOAD" -eq 1 ]]; then
  echo "Done. Check App Store Connect -> TestFlight once Apple finishes processing build ${BUILD_NUMBER}."
else
  echo "Done. Archive: ${ARCHIVE_PATH}"
  echo "      Export:  ${EXPORT_PATH}"
  echo "Upload via Apple Transporter, Xcode Organizer, or re-run with --upload."
fi
