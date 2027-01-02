#!/usr/bin/env bash
set -euo pipefail

# Repeatable macOS-only (mbp) PaidRelease archive, Developer ID signing,
# Apple notarization, stapling, and DMG packaging workflow for PocketAgentMacPaid
# (`com.shifamily.pocketagent.macos`, PA-427).
#
# IMPORTANT: All Developer ID signing, notarization, and distribution packaging
# MUST run on Apple hardware (macOS 14+ / mbp) with Xcode installed. Never use
# `x86sim dev_ship` or Linux toolchains for distribution builds, and NEVER commit
# Team IDs, signing certificates, notary keychain profiles, or `.p8` keys.
#
# Required env vars:
#   DEVELOPMENT_TEAM              10-char Apple Developer Team ID (never committed)
#
# Optional build/packaging env vars:
#   MARKETING_VERSION             SemVer string, e.g. 1.0.0 (defaults to project.yml)
#   CURRENT_PROJECT_VERSION       Positive integer build number (defaults to UTC YYYYMMDDHHMM)
#   POCKETAGENT_GIT_SHA           7-char git SHA override (defaults to git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME        UTC timestamp override (defaults to "YYYY-MM-DD HH:mm UTC")
#   APNS_RELAY_URL                Optional public https:// stateless APNs relay URL (no credentials)
#   OUTPUT_DIR / ARCHIVE_DIR      Output directory (defaults to apps/ios/build/macos-release)
#   DERIVED_DATA_DIR              Optional Xcode DerivedData path
#   DMG_VOLUME_NAME               Volume name for the exported DMG (defaults to PocketAgent)
#
# Optional manual signing env vars (defaults to Xcode Automatic Signing):
#   DEVELOPER_ID_IDENTITY         Developer ID Application cert name or SHA-1
#                                 (used for DMG signing; auto-detected from exported .app if unset;
#                                 required when PROVISIONING_PROFILE_SPECIFIER is set)
#   PROVISIONING_PROFILE_SPECIFIER
#                                 Provisioning profile name/UUID for com.shifamily.pocketagent.macos
#                                 (switches export signingStyle from automatic to manual)
#   WIDGETS_PROVISIONING_PROFILE_SPECIFIER
#                                 Optional manual provisioning profile for com.shifamily.pocketagent.macos.widgets
#   SHARE_PROVISIONING_PROFILE_SPECIFIER
#                                 Optional manual provisioning profile for com.shifamily.pocketagent.macos.share
#
# Notarization auth env vars (choose EXACTLY ONE unless --skip-notarize or --archive-only):
#   1) Keychain profile (recommended for interactive mbp runs):
#        NOTARY_KEYCHAIN_PROFILE  Profile stored via `xcrun notarytool store-credentials`
#        NOTARY_KEYCHAIN_PATH     Optional keychain path (defaults to login keychain)
#   2) App Store Connect API key (recommended for headless/CI runs):
#        ASC_API_KEY_PATH         Path to AuthKey_<ID>.p8 (never committed)
#        ASC_API_KEY_ID           App Store Connect API Key ID
#        ASC_API_ISSUER_ID        App Store Connect Issuer UUID
#   3) Apple ID + app-specific password:
#        APPLE_ID                 Apple Developer account email
#        APPLE_APP_SPECIFIC_PASSWORD
#                                 App-specific password (paired with DEVELOPMENT_TEAM)
#
# Options:
#   --skip-notarize               Archive, Developer ID export, verify & pack DMG without notarytool
#   --skip-dmg                    Archive, export & notarize/staple .app only (skip DMG creation)
#   --archive-only                Generate project & run xcodebuild archive only (stop at .xcarchive)
#   --output <dir>                Override output directory
#   --volname <name>              Override DMG volume name (defaults to PocketAgent)
#   -h, --help                    Show this help message and exit
#
# Usage:
#   DEVELOPMENT_TEAM=ABCDE12345 NOTARY_KEYCHAIN_PROFILE=pocketagent-notary \
#     ./scripts/archive-macos-release.sh
#   DEVELOPMENT_TEAM=ABCDE12345 ASC_API_KEY_PATH=~/secrets/AuthKey_XXXXXXXXXX.p8 \
#     ASC_API_KEY_ID=XXXXXXXXXX ASC_API_ISSUER_ID=00000000-0000-0000-0000-000000000000 \
#     ./scripts/archive-macos-release.sh
#   DEVELOPMENT_TEAM=ABCDE12345 ./scripts/archive-macos-release.sh --skip-notarize

print_help() {
  sed -n '4,63p' "$0" | sed 's/^# \{0,1\}//'
}

SKIP_NOTARIZE=0
SKIP_DMG=0
ARCHIVE_ONLY=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${OUTPUT_DIR:-${ARCHIVE_DIR:-${IOS_DIR}/build/macos-release}}"
VOL_NAME="${DMG_VOLUME_NAME:-PocketAgent}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-notarize)
      SKIP_NOTARIZE=1
      shift
      ;;
    --skip-dmg)
      SKIP_DMG=1
      shift
      ;;
    --archive-only)
      ARCHIVE_ONLY=1
      shift
      ;;
    --output)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --output requires a directory path." >&2
        exit 1
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --volname)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "error: --volname requires a volume name." >&2
        exit 1
      fi
      VOL_NAME="$2"
      shift 2
      ;;
    -h|--help)
      print_help
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      echo "Run '$0 --help' for usage." >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: archive-macos-release.sh must run on macOS 14+ (mbp) with Xcode installed." >&2
  echo "Apple's SDK license restricts Developer ID signing and notarization to Apple hardware." >&2
  echo "Do NOT use x86sim dev_ship or Linux toolchains for macOS distribution builds." >&2
  exit 1
fi

REQUIRED_CMDS=(xcodegen xcodebuild plutil codesign spctl)
if [[ "$ARCHIVE_ONLY" -eq 0 ]]; then
  REQUIRED_CMDS+=(ditto)
  if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
    REQUIRED_CMDS+=(xcrun)
  fi
  if [[ "$SKIP_DMG" -eq 0 ]]; then
    REQUIRED_CMDS+=(hdiutil shasum)
  fi
fi

for cmd in "${REQUIRED_CMDS[@]}"; do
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

TEAM_ID="${DEVELOPMENT_TEAM:-}"
if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "error: DEVELOPMENT_TEAM must be set to a valid 10-character Apple Developer Team ID." >&2
  echo "Example: DEVELOPMENT_TEAM=ABCDE12345 NOTARY_KEYCHAIN_PROFILE=my-notary $0" >&2
  exit 1
fi

BUILD_NUMBER="${CURRENT_PROJECT_VERSION:-$(date -u +%Y%m%d%H%M)}"
if [[ ! "$BUILD_NUMBER" =~ ^[0-9]+$ ]]; then
  echo "error: CURRENT_PROJECT_VERSION must be a positive integer (got: $BUILD_NUMBER)." >&2
  exit 1
fi

if [[ -n "${MARKETING_VERSION:-}" ]]; then
  if [[ ! "${MARKETING_VERSION}" =~ ^[0-9]+(\.[0-9]+){1,2}(-[0-9A-Za-z.-]+)?$ ]]; then
    echo "error: MARKETING_VERSION must be a valid version string (got: ${MARKETING_VERSION})." >&2
    exit 1
  fi
fi

if [[ -n "${APNS_RELAY_URL:-}" ]]; then
  if [[ ! "${APNS_RELAY_URL}" =~ ^https:// ]] || [[ "${APNS_RELAY_URL}" == *"@"* ]]; then
    echo "error: APNS_RELAY_URL must be an https:// URL without embedded credentials." >&2
    exit 1
  fi
fi

if [[ -z "$VOL_NAME" || "$VOL_NAME" == */* ]]; then
  echo "error: DMG_VOLUME_NAME / --volname must be non-empty and must not contain '/'." >&2
  exit 1
fi

DEV_ID_IDENTITY="${DEVELOPER_ID_IDENTITY:-}"
PROFILE_SPEC="${PROVISIONING_PROFILE_SPECIFIER:-}"
WIDGETS_PROFILE_SPEC="${WIDGETS_PROVISIONING_PROFILE_SPECIFIER:-}"
SHARE_PROFILE_SPEC="${SHARE_PROVISIONING_PROFILE_SPECIFIER:-}"
if [[ -n "$PROFILE_SPEC" && -z "$DEV_ID_IDENTITY" ]]; then
  echo "error: PROVISIONING_PROFILE_SPECIFIER requires DEVELOPER_ID_IDENTITY to be set for manual signing." >&2
  exit 1
fi

# Validate optional App Store Connect API key tuple (used by xcodebuild and/or notarytool).
HAS_ASC_KEY=0
if [[ -n "${ASC_API_KEY_PATH:-}" || -n "${ASC_API_KEY_ID:-}" || -n "${ASC_API_ISSUER_ID:-}" ]]; then
  if [[ -z "${ASC_API_KEY_PATH:-}" || -z "${ASC_API_KEY_ID:-}" || -z "${ASC_API_ISSUER_ID:-}" ]]; then
    echo "error: ASC_API_KEY_PATH, ASC_API_KEY_ID, and ASC_API_ISSUER_ID must all be set together." >&2
    exit 1
  fi
  if [[ ! -f "${ASC_API_KEY_PATH}" || ! -r "${ASC_API_KEY_PATH}" ]]; then
    echo "error: ASC_API_KEY_PATH does not exist or is not readable: ${ASC_API_KEY_PATH}" >&2
    exit 1
  fi
  HAS_ASC_KEY=1
fi

# Validate optional Apple ID + app-specific password tuple (never echoed).
HAS_APPLE_ID=0
if [[ -n "${APPLE_ID:-}" || -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]]; then
  if [[ -z "${APPLE_ID:-}" || -z "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]]; then
    echo "error: APPLE_ID and APPLE_APP_SPECIFIC_PASSWORD must both be set together." >&2
    exit 1
  fi
  HAS_APPLE_ID=1
fi

HAS_KEYCHAIN_PROFILE=0
if [[ -n "${NOTARY_KEYCHAIN_PROFILE:-}" ]]; then
  HAS_KEYCHAIN_PROFILE=1
fi

# Fail fast BEFORE running xcodebuild if notarization is requested without unambiguous auth.
NOTARY_AUTH_ARGS=()
NOTARY_AUTH_DESC=""
if [[ "$ARCHIVE_ONLY" -eq 0 && "$SKIP_NOTARIZE" -eq 0 ]]; then
  NOTARY_MODE_COUNT=$((HAS_KEYCHAIN_PROFILE + HAS_ASC_KEY + HAS_APPLE_ID))
  if [[ "$NOTARY_MODE_COUNT" -eq 0 ]]; then
    echo "error: notarization requires credentials via ONE of:" >&2
    echo "  1) NOTARY_KEYCHAIN_PROFILE (created via 'xcrun notarytool store-credentials')" >&2
    echo "  2) ASC_API_KEY_PATH + ASC_API_KEY_ID + ASC_API_ISSUER_ID" >&2
    echo "  3) APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD (paired with DEVELOPMENT_TEAM)" >&2
    echo "Or pass --skip-notarize to archive/export/sign without submitting to Apple Notary." >&2
    exit 1
  fi
  if [[ "$NOTARY_MODE_COUNT" -gt 1 ]]; then
    echo "error: multiple notarization auth methods are set simultaneously; specify only ONE of" >&2
    echo "NOTARY_KEYCHAIN_PROFILE, ASC_API_KEY_*, or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD." >&2
    exit 1
  fi

  if [[ "$HAS_KEYCHAIN_PROFILE" -eq 1 ]]; then
    NOTARY_AUTH_ARGS=(--keychain-profile "${NOTARY_KEYCHAIN_PROFILE}")
    if [[ -n "${NOTARY_KEYCHAIN_PATH:-}" ]]; then
      NOTARY_AUTH_ARGS+=(--keychain "${NOTARY_KEYCHAIN_PATH}")
    fi
    NOTARY_AUTH_DESC="keychain profile (${NOTARY_KEYCHAIN_PROFILE})"
  elif [[ "$HAS_ASC_KEY" -eq 1 ]]; then
    NOTARY_AUTH_ARGS=(
      --key "${ASC_API_KEY_PATH}"
      --key-id "${ASC_API_KEY_ID}"
      --issuer "${ASC_API_ISSUER_ID}"
    )
    NOTARY_AUTH_DESC="App Store Connect API key (${ASC_API_KEY_ID})"
  else
    NOTARY_AUTH_ARGS=(
      --apple-id "${APPLE_ID}"
      --password "${APPLE_APP_SPECIFIC_PASSWORD}"
      --team-id "${TEAM_ID}"
    )
    NOTARY_AUTH_DESC="Apple ID (${APPLE_ID})"
  fi
fi

TEMPLATE_PATH="${IOS_DIR}/Resources/ExportOptions-MacPaidRelease.plist.template"
if [[ "$ARCHIVE_ONLY" -eq 0 && ! -f "$TEMPLATE_PATH" ]]; then
  echo "error: missing export options template: ${TEMPLATE_PATH}" >&2
  exit 1
fi

ARCHIVE_PATH="${OUT_DIR}/PocketAgentMacPaid.xcarchive"
EXPORT_PATH="${OUT_DIR}/export"
EXPORT_OPTIONS_PATH="${OUT_DIR}/ExportOptions-MacPaidRelease.plist"
NOTARY_ZIP_PATH="${OUT_DIR}/.PocketAgent-notary-upload.zip"
DMG_STAGING_DIR="${OUT_DIR}/.dmg-staging"

cleanup() {
  rm -rf "${NOTARY_ZIP_PATH}" "${DMG_STAGING_DIR}"
}
trap cleanup EXIT

mkdir -p "${OUT_DIR}"
rm -rf "${ARCHIVE_PATH}" "${EXPORT_PATH}" "${EXPORT_OPTIONS_PATH}" "${NOTARY_ZIP_PATH}" "${DMG_STAGING_DIR}"

REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

XCODE_AUTH_ARGS=()
SIGNING_STYLE="automatic"
EXTRA_SETTINGS=(
  "DEVELOPMENT_TEAM=${TEAM_ID}"
  "CURRENT_PROJECT_VERSION=${BUILD_NUMBER}"
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}"
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}"
)
if [[ -n "${MARKETING_VERSION:-}" ]]; then
  EXTRA_SETTINGS+=("MARKETING_VERSION=${MARKETING_VERSION}")
fi

if [[ -n "$PROFILE_SPEC" ]]; then
  SIGNING_STYLE="manual"
  EXTRA_SETTINGS+=(
    "CODE_SIGN_STYLE=Manual"
    "CODE_SIGN_IDENTITY=${DEV_ID_IDENTITY}"
    "PROVISIONING_PROFILE_SPECIFIER=${PROFILE_SPEC}"
  )
else
  XCODE_AUTH_ARGS+=(-allowProvisioningUpdates)
  if [[ "$HAS_ASC_KEY" -eq 1 ]]; then
    XCODE_AUTH_ARGS+=(
      -authenticationKeyPath "${ASC_API_KEY_PATH}"
      -authenticationKeyID "${ASC_API_KEY_ID}"
      -authenticationKeyIssuerID "${ASC_API_ISSUER_ID}"
    )
  fi
fi

ARCHIVE_CMD=(
  xcodebuild archive
  -project "${IOS_DIR}/PocketAgent.xcodeproj"
  -scheme PocketAgentMacPaid
  -configuration PaidRelease
  -destination "generic/platform=macOS"
  -archivePath "${ARCHIVE_PATH}"
)
if [[ -n "${DERIVED_DATA_DIR:-}" ]]; then
  ARCHIVE_CMD+=(-derivedDataPath "${DERIVED_DATA_DIR}")
fi
ARCHIVE_CMD+=("${XCODE_AUTH_ARGS[@]}" "${EXTRA_SETTINGS[@]}")

echo "==> Archiving PocketAgentMacPaid (PaidRelease, build ${BUILD_NUMBER}, signing: ${SIGNING_STYLE})"
"${ARCHIVE_CMD[@]}"

if [[ ! -d "${ARCHIVE_PATH}" ]]; then
  echo "error: expected archive not found at ${ARCHIVE_PATH}" >&2
  exit 1
fi

if [[ -n "${APNS_RELAY_URL:-}" ]]; then
  echo "==> Embedding PocketAgentAPNsRelayURL into archived Info.plist"
  plutil -replace PocketAgentAPNsRelayURL -string "${APNS_RELAY_URL}" \
    "${ARCHIVE_PATH}/Products/Applications/PocketAgent.app/Contents/Info.plist"
fi

if [[ "$ARCHIVE_ONLY" -eq 1 ]]; then
  echo "==> Archive complete (--archive-only): ${ARCHIVE_PATH}"
  exit 0
fi

echo "==> Rendering ${EXPORT_OPTIONS_PATH} (method=developer-id, signingStyle=${SIGNING_STYLE})"
sed \
  -e "s/__APPLE_TEAM_ID__/${TEAM_ID}/g" \
  -e "s/__SIGNING_STYLE__/${SIGNING_STYLE}/g" \
  "${TEMPLATE_PATH}" > "${EXPORT_OPTIONS_PATH}"

if [[ "$SIGNING_STYLE" == "manual" ]]; then
  plutil -replace signingCertificate -string "${DEV_ID_IDENTITY}" "${EXPORT_OPTIONS_PATH}"
  plutil -replace provisioningProfiles -xml "<dict/>" "${EXPORT_OPTIONS_PATH}"
  plutil -replace "provisioningProfiles.com\.shifamily\.pocketagent\.macos" -string "${PROFILE_SPEC}" "${EXPORT_OPTIONS_PATH}"
  if [[ -n "${WIDGETS_PROFILE_SPEC}" ]]; then
    plutil -replace "provisioningProfiles.com\.shifamily\.pocketagent\.macos\.widgets" -string "${WIDGETS_PROFILE_SPEC}" "${EXPORT_OPTIONS_PATH}"
  fi
  if [[ -n "${SHARE_PROFILE_SPEC}" ]]; then
    plutil -replace "provisioningProfiles.com\.shifamily\.pocketagent\.macos\.share" -string "${SHARE_PROFILE_SPEC}" "${EXPORT_OPTIONS_PATH}"
  fi
fi
plutil -lint "${EXPORT_OPTIONS_PATH}" >/dev/null

echo "==> Exporting Developer ID signed PocketAgent.app to ${EXPORT_PATH}"
xcodebuild -exportArchive \
  -archivePath "${ARCHIVE_PATH}" \
  -exportOptionsPlist "${EXPORT_OPTIONS_PATH}" \
  -exportPath "${EXPORT_PATH}" \
  "${XCODE_AUTH_ARGS[@]}"

EXPORTED_APP="${EXPORT_PATH}/PocketAgent.app"
if [[ ! -d "${EXPORTED_APP}" ]]; then
  echo "error: expected exported app bundle not found at ${EXPORTED_APP}" >&2
  exit 1
fi

echo "==> Verifying exported .app bundle, signature, Hardened Runtime, Sandbox, and entitlements"
INFO_PLIST="${EXPORTED_APP}/Contents/Info.plist"
plutil -lint "${INFO_PLIST}" >/dev/null

BUNDLE_ID="$(plutil -extract CFBundleIdentifier raw "${INFO_PLIST}")"
if [[ "${BUNDLE_ID}" != "com.shifamily.pocketagent.macos" ]]; then
  echo "error: unexpected CFBundleIdentifier '${BUNDLE_ID}' (expected com.shifamily.pocketagent.macos)" >&2
  exit 1
fi

APP_PREFIX="$(plutil -extract PocketAgentAppIdentifierPrefix raw "${INFO_PLIST}" 2>/dev/null || true)"
if [[ -z "${APP_PREFIX}" || "${APP_PREFIX}" == *'$('* ]]; then
  echo "error: PocketAgentAppIdentifierPrefix was not expanded in ${INFO_PLIST} (got: '${APP_PREFIX}')." >&2
  exit 1
fi

EMBEDDED_GIT_SHA="$(plutil -extract PocketAgentGitSha raw "${INFO_PLIST}" 2>/dev/null || true)"
if [[ -z "${EMBEDDED_GIT_SHA}" || "${EMBEDDED_GIT_SHA}" == *'$('* ]]; then
  echo "error: PocketAgentGitSha was not expanded in ${INFO_PLIST} (got: '${EMBEDDED_GIT_SHA}')." >&2
  exit 1
fi
EMBEDDED_BUILD_TIME="$(plutil -extract PocketAgentBuildTime raw "${INFO_PLIST}" 2>/dev/null || true)"
if [[ "${EMBEDDED_BUILD_TIME}" == *'$('* ]]; then
  echo "error: PocketAgentBuildTime was not expanded in ${INFO_PLIST} (got: '${EMBEDDED_BUILD_TIME}')." >&2
  exit 1
fi

for required_res in BridgeScript.js PrivacyInfo.xcprivacy; do
  if [[ ! -f "${EXPORTED_APP}/Contents/Resources/${required_res}" ]]; then
    echo "error: required resource missing: Contents/Resources/${required_res}" >&2
    exit 1
  fi
done
plutil -lint "${EXPORTED_APP}/Contents/Resources/PrivacyInfo.xcprivacy" >/dev/null

codesign --verify --deep --strict --verbose=2 "${EXPORTED_APP}"

CODESIGN_INFO="$(codesign -dvv "${EXPORTED_APP}" 2>&1)"
if ! echo "${CODESIGN_INFO}" | grep -Eq 'flags=.*runtime'; then
  echo "error: exported .app does not have Hardened Runtime enabled." >&2
  exit 1
fi
if ! echo "${CODESIGN_INFO}" | grep -Fq "Authority=Developer ID Application:"; then
  echo "error: exported .app is not signed with a 'Developer ID Application' certificate." >&2
  exit 1
fi

ENTITLEMENTS_XML="$(codesign -d --entitlements - --xml "${EXPORTED_APP}" 2>/dev/null || true)"
for required_ent in \
  com.apple.security.app-sandbox \
  com.apple.security.network.client \
  group.com.shifamily.pocketagent \
  com.shifamily.pocketagent.shared \
  com.apple.developer.aps-environment \
  com.apple.developer.ubiquity-kvstore-identifier \
  com.apple.developer.usernotifications.time-sensitive; do
  if ! echo "${ENTITLEMENTS_XML}" | grep -Fq "${required_ent}"; then
    echo "error: expected entitlement missing from signed PocketAgentMacPaid: ${required_ent}" >&2
    exit 1
  fi
done

if echo "${ENTITLEMENTS_XML}" | grep -Fq "com.apple.security.get-task-allow"; then
  echo "error: forbidden debug entitlement com.apple.security.get-task-allow found in release build." >&2
  exit 1
fi

echo "==> Verifying embedded PaidRelease extensions (PA-428: Widgets & Share Extension)"
verify_embedded_extension() {
  local appex_name="$1"
  local expected_bundle_id="$2"
  local expected_ext_point="$3"
  local appex_path="${EXPORTED_APP}/Contents/PlugIns/${appex_name}"

  if [[ ! -d "${appex_path}" ]]; then
    echo "error: expected embedded extension missing: Contents/PlugIns/${appex_name}" >&2
    exit 1
  fi
  local ext_info="${appex_path}/Contents/Info.plist"
  plutil -lint "${ext_info}" >/dev/null
  local ext_id
  ext_id="$(plutil -extract CFBundleIdentifier raw "${ext_info}")"
  if [[ "${ext_id}" != "${expected_bundle_id}" ]]; then
    echo "error: unexpected extension CFBundleIdentifier '${ext_id}' (expected ${expected_bundle_id})" >&2
    exit 1
  fi
  local ext_point
  ext_point="$(plutil -extract NSExtension.NSExtensionPointIdentifier raw "${ext_info}")"
  if [[ "${ext_point}" != "${expected_ext_point}" ]]; then
    echo "error: unexpected NSExtensionPointIdentifier '${ext_point}' in ${appex_name} (expected ${expected_ext_point})" >&2
    exit 1
  fi
  local ext_prefix
  ext_prefix="$(plutil -extract PocketAgentAppIdentifierPrefix raw "${ext_info}" 2>/dev/null || true)"
  if [[ -z "${ext_prefix}" || "${ext_prefix}" == *'$('* ]]; then
    echo "error: PocketAgentAppIdentifierPrefix was not expanded in ${ext_info}" >&2
    exit 1
  fi
  if [[ ! -f "${appex_path}/Contents/Resources/PrivacyInfo.xcprivacy" ]]; then
    echo "error: PrivacyInfo.xcprivacy missing from ${appex_name}" >&2
    exit 1
  fi
  plutil -lint "${appex_path}/Contents/Resources/PrivacyInfo.xcprivacy" >/dev/null

  codesign --verify --strict --verbose=2 "${appex_path}"
  local ext_cs
  ext_cs="$(codesign -dvv "${appex_path}" 2>&1)"
  if ! echo "${ext_cs}" | grep -Eq 'flags=.*runtime'; then
    echo "error: ${appex_name} does not have Hardened Runtime enabled." >&2
    exit 1
  fi
  local ext_ent
  ext_ent="$(codesign -d --entitlements - --xml "${appex_path}" 2>/dev/null || true)"
  for req_ent in \
    com.apple.security.app-sandbox \
    com.apple.security.network.client \
    group.com.shifamily.pocketagent \
    com.shifamily.pocketagent.shared; do
    if ! echo "${ext_ent}" | grep -Fq "${req_ent}"; then
      echo "error: expected entitlement '${req_ent}' missing from ${appex_name}" >&2
      exit 1
    fi
  done
  if echo "${ext_ent}" | grep -Fq "com.apple.security.get-task-allow"; then
    echo "error: forbidden debug entitlement com.apple.security.get-task-allow found in ${appex_name}" >&2
    exit 1
  fi
  for forbidden_ext_ent in \
    com.apple.developer.aps-environment \
    aps-environment \
    com.apple.developer.ubiquity-kvstore-identifier; do
    if echo "${ext_ent}" | grep -Fq "${forbidden_ext_ent}"; then
      echo "error: forbidden app-only entitlement ${forbidden_ext_ent} found in ${appex_name}" >&2
      exit 1
    fi
  done
}

verify_embedded_extension \
  "PocketAgentMacWidgetsExtension.appex" \
  "com.shifamily.pocketagent.macos.widgets" \
  "com.apple.widgetkit-extension"
verify_embedded_extension \
  "PocketAgentMacShareExtension.appex" \
  "com.shifamily.pocketagent.macos.share" \
  "com.apple.share-services"

APP_VERSION="$(plutil -extract CFBundleShortVersionString raw "${INFO_PLIST}")"
echo "==> Signature & entitlements verified (id=${BUNDLE_ID}, version=${APP_VERSION} (${BUILD_NUMBER}))"

if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
  echo "==> Packaging temporary zip and submitting .app for Apple notarization (${NOTARY_AUTH_DESC})"
  ditto -c -k --keepParent "${EXPORTED_APP}" "${NOTARY_ZIP_PATH}"
  xcrun notarytool submit "${NOTARY_ZIP_PATH}" "${NOTARY_AUTH_ARGS[@]}" --wait
  rm -f "${NOTARY_ZIP_PATH}"

  echo "==> Stapling and validating notarization ticket on ${EXPORTED_APP}"
  xcrun stapler staple "${EXPORTED_APP}"
  xcrun stapler validate "${EXPORTED_APP}"
  spctl -a -vvv -t exec "${EXPORTED_APP}"
fi

DMG_PATH=""
if [[ "$SKIP_DMG" -eq 0 ]]; then
  DMG_SIGN_IDENTITY="${DEV_ID_IDENTITY}"
  if [[ -z "${DMG_SIGN_IDENTITY}" ]]; then
    DMG_SIGN_IDENTITY="$(echo "${CODESIGN_INFO}" | sed -n 's/^Authority=\(Developer ID Application:.*\)$/\1/p' | head -n 1)"
  fi
  if [[ -z "${DMG_SIGN_IDENTITY}" ]]; then
    echo "error: could not determine Developer ID Application identity for DMG signing; set DEVELOPER_ID_IDENTITY." >&2
    exit 1
  fi

  DMG_PATH="${OUT_DIR}/PocketAgent-${APP_VERSION}-${BUILD_NUMBER}-macOS.dmg"
  rm -f "${DMG_PATH}" "${DMG_PATH}.sha256"

  echo "==> Creating compressed DMG: ${DMG_PATH}"
  mkdir -p "${DMG_STAGING_DIR}"
  ditto "${EXPORTED_APP}" "${DMG_STAGING_DIR}/PocketAgent.app"
  ln -s /Applications "${DMG_STAGING_DIR}/Applications"
  hdiutil create \
    -volname "${VOL_NAME}" \
    -srcfolder "${DMG_STAGING_DIR}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}"
  rm -rf "${DMG_STAGING_DIR}"

  echo "==> Signing DMG with Developer ID (${DMG_SIGN_IDENTITY})"
  codesign --force --timestamp --sign "${DMG_SIGN_IDENTITY}" "${DMG_PATH}"
  codesign --verify --verbose=2 "${DMG_PATH}"

  if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
    echo "==> Submitting DMG for Apple notarization (${NOTARY_AUTH_DESC})"
    xcrun notarytool submit "${DMG_PATH}" "${NOTARY_AUTH_ARGS[@]}" --wait

    echo "==> Stapling and validating notarization ticket on ${DMG_PATH}"
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"
    spctl -a -vvv -t open --context context:primary-signature "${DMG_PATH}"
  fi

  (cd "${OUT_DIR}" && shasum -a 256 "$(basename "${DMG_PATH}")" > "${DMG_PATH}.sha256")
fi

echo ""
echo "Done (PocketAgentMacPaid PaidRelease):"
echo "  Archive: ${ARCHIVE_PATH}"
echo "  App:     ${EXPORTED_APP}"
if [[ -n "${DMG_PATH}" ]]; then
  echo "  DMG:     ${DMG_PATH}"
  echo "  SHA-256: ${DMG_PATH}.sha256"
fi
if [[ "$SKIP_NOTARIZE" -eq 1 ]]; then
  echo "  Note:    Notarization was skipped (--skip-notarize). Re-run with notary credentials before distributing."
fi
