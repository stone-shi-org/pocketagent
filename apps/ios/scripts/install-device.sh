#!/usr/bin/env bash
set -euo pipefail

# Build PocketAgent on macOS (mbp) and install + launch onto a paired physical
# iPhone and/or iPad over Wi-Fi (or USB) using Xcode's `xcodebuild` and
# `xcrun devicectl` — zero Xcode GUI required after one-time USB pairing.
#
# Defaults to `FreeRelease` (optimized `-O` wholemodule non-debug build with
# zero paid entitlements, compatible with a free Personal Team Apple ID).
#
# Optional env vars:
#   DEVELOPMENT_TEAM          10-char Team ID (auto-detected if 1 Apple Development cert exists)
#   PRODUCT_BUNDLE_IDENTIFIER override bundle ID (FreeDev / FreeRelease only)
#   POCKETAGENT_GIT_SHA       7-char git SHA override (defaults to git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME    UTC timestamp override (defaults to "YYYY-MM-DD HH:mm UTC")
#   DERIVED_DATA_DIR          build cache dir (defaults to ~/Library/Caches/PocketAgent/device-derived)
#
# Usage:
#   ./scripts/install-device.sh --list
#   ./scripts/install-device.sh --device "Stone's iPhone"
#   ./scripts/install-device.sh --device "Stone's iPad"
#   ./scripts/install-device.sh --all
#   ./scripts/install-device.sh --config FreeDev --device "Stone's iPhone"
#   DEVELOPMENT_TEAM=ABCDE12345 ./scripts/install-device.sh --config PaidRelease --all

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: install-device.sh must run on macOS (mbp) with Xcode installed." >&2
  exit 1
fi

CONFIG="FreeRelease"
DEVICE_ARG=""
INSTALL_ALL=0
LIST_ONLY=0
LAUNCH=1
ALLOW_PARTIAL=0
BUNDLE_ID_OVERRIDE="${PRODUCT_BUNDLE_IDENTIFIER:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      shift
      ;;
    --device)
      DEVICE_ARG="${2:-}"
      if [[ -z "$DEVICE_ARG" ]]; then
        echo "error: --device requires a device name, CoreDevice UUID, or UDID." >&2
        exit 1
      fi
      shift 2
      ;;
    --all)
      INSTALL_ALL=1
      shift
      ;;
    --config)
      CONFIG="${2:-}"
      case "$CONFIG" in
        FreeRelease|FreeDev|PaidRelease) ;;
        *)
          echo "error: --config must be FreeRelease, FreeDev, or PaidRelease (got: $CONFIG)." >&2
          exit 1
          ;;
      esac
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
    --no-launch)
      LAUNCH=0
      shift
      ;;
    --allow-partial)
      ALLOW_PARTIAL=1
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

for cmd in xcodegen xcodebuild xcrun python3 security openssl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: required command '$cmd' is not installed on this Mac." >&2
    exit 1
  fi
done

# Extract valid Apple Development Team IDs from the X.509 Organizational Unit
# (`OU=`) of valid codesigning certs — NOT the parenthesized member ID in `CN`,
# which differs from `DEVELOPMENT_TEAM` on free Personal Team Apple IDs.
# Prints "TEAM_ID<TAB>CN" lines (deduplicated by TEAM_ID).
detect_teams() {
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

teams = {}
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
    cn_m = re.search(r"(?:^|[,/=\s])CN=([^,/\n]+)", out, flags=re.M)
    if ou_m:
        team_id = ou_m.group(1)
        cn = cn_m.group(1).strip() if cn_m else ""
        teams.setdefault(team_id, cn)

for team_id in sorted(teams):
    print(f"{team_id}\t{teams[team_id]}")
PY
}

if [[ "$LIST_ONLY" == "1" ]]; then
  echo "==> Paired iOS / iPadOS devices (Wi-Fi & USB):"
  xcrun devicectl list devices
  echo ""
  echo "==> Detected Apple Development Team IDs (cert OU) in login Keychain:"
  TEAMS="$(detect_teams || true)"
  if [[ -n "$TEAMS" ]]; then
    while IFS=$'\t' read -r tid tcn; do
      [[ -n "$tid" ]] && echo "  - ${tid}  (${tcn})"
    done <<< "$TEAMS"
  else
    echo "  (none found — sign into Xcode -> Settings -> Accounts once first)"
  fi
  exit 0
fi

if [[ "$INSTALL_ALL" == "1" && -n "$DEVICE_ARG" ]]; then
  echo "error: use either --device <name> or --all, not both." >&2
  exit 1
fi

if [[ "$CONFIG" == "PaidRelease" && -n "$BUNDLE_ID_OVERRIDE" ]]; then
  echo "error: --bundle-id override is only supported for FreeDev / FreeRelease (PaidRelease embeds extensions tied to com.shifamily.pocketagent)." >&2
  exit 1
fi

TEAM_ID="${DEVELOPMENT_TEAM:-}"
if [[ -z "$TEAM_ID" ]]; then
  DETECTED_TEAMS=()
  DETECTED_LABELS=()
  while IFS=$'\t' read -r tid tcn; do
    if [[ -n "$tid" ]]; then
      DETECTED_TEAMS+=("$tid")
      DETECTED_LABELS+=("${tid}  (${tcn})")
    fi
  done < <(detect_teams || true)
  if [[ "${#DETECTED_TEAMS[@]}" -eq 1 ]]; then
    TEAM_ID="${DETECTED_TEAMS[0]}"
    echo "==> Auto-detected DEVELOPMENT_TEAM=${TEAM_ID}"
  elif [[ "${#DETECTED_TEAMS[@]}" -gt 1 ]]; then
    echo "error: multiple Apple Development Team IDs found in Keychain:" >&2
    printf '  - %s\n' "${DETECTED_LABELS[@]}" >&2
    echo "Re-run with DEVELOPMENT_TEAM=<10-CHAR-ID> $0 ..." >&2
    exit 1
  else
    echo "error: no Apple Development Team ID found in Keychain." >&2
    echo "Open Xcode -> Settings -> Accounts (free or paid Apple ID) or pass DEVELOPMENT_TEAM=<10-CHAR-ID>." >&2
    exit 1
  fi
fi

if [[ ! "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "error: DEVELOPMENT_TEAM must be a 10-character alphanumeric ID (got: $TEAM_ID)." >&2
  exit 1
fi

TMP_JSON="$(mktemp -t pa-devices.XXXXXX.json)"
trap 'rm -f "$TMP_JSON"' EXIT

xcrun devicectl list devices --json-output "$TMP_JSON" >/dev/null

# Resolve target device(s): prints "identifier<TAB>udid<TAB>name<TAB>transport" lines.
RESOLVED_RAW="$(
  python3 - "$TMP_JSON" "$DEVICE_ARG" "$INSTALL_ALL" <<'PY'
import json, sys

json_path, query, install_all = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
with open(json_path, "r", encoding="utf-8") as fh:
    data = json.load(fh)

devices = data.get("result", {}).get("devices", [])
ios_devices = []
for d in devices:
    hw = d.get("hardwareProperties", {}) or {}
    platform = (hw.get("platform") or "").lower()
    device_type = (hw.get("deviceType") or "").lower()
    if platform != "ios" and device_type not in ("iphone", "ipad"):
        continue
    conn = d.get("connectionProperties", {}) or {}
    pairing = (conn.get("pairingState") or "").lower()
    if pairing != "paired":
        continue
    props = d.get("deviceProperties", {}) or {}
    ident = d.get("identifier") or ""
    udid = hw.get("udid") or ""
    name = props.get("name") or ident
    transport = conn.get("transportType") or "unknown"
    tunnel = (conn.get("tunnelState") or "").lower()
    ios_devices.append((ident, udid, name, transport, tunnel))

if not ios_devices:
    sys.stderr.write("error: no paired iPhone/iPad found. Pair once over USB in Xcode -> Window -> Devices and Simulators.\n")
    sys.exit(2)

if install_all:
    for row in ios_devices:
        print("\t".join(row))
    sys.exit(0)

if query:
    q = query.lower()
    matches = [
        row for row in ios_devices
        if row[0].lower() == q or row[1].lower() == q or row[2].lower() == q
    ]
    if not matches:
        matches = [row for row in ios_devices if q in row[2].lower()]
    if len(matches) == 1:
        print("\t".join(matches[0]))
        sys.exit(0)
    if len(matches) > 1:
        sys.stderr.write(f"error: '{query}' matched multiple devices:\n")
        for r in matches:
            sys.stderr.write(f"  - {r[2]} ({r[3]}, id={r[0]})\n")
        sys.exit(2)
    sys.stderr.write(f"error: device '{query}' not found among paired iOS/iPadOS devices:\n")
    for r in ios_devices:
        sys.stderr.write(f"  - {r[2]} ({r[3]}, id={r[0]})\n")
    sys.exit(2)

if len(ios_devices) == 1:
    print("\t".join(ios_devices[0]))
    sys.exit(0)

sys.stderr.write("error: multiple paired iOS/iPadOS devices found. Pass --device \"<name>\" or --all:\n")
for r in ios_devices:
    sys.stderr.write(f"  - {r[2]} ({r[3]}, id={r[0]})\n")
sys.exit(2)
PY
)"

RESOLVED_DEVICES=()
while IFS= read -r line; do
  [[ -n "$line" ]] && RESOLVED_DEVICES+=("$line")
done <<< "$RESOLVED_RAW"

if [[ "${#RESOLVED_DEVICES[@]}" -eq 0 ]]; then
  echo "error: no target device resolved." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"
DERIVED_DIR="${DERIVED_DATA_DIR:-${HOME}/Library/Caches/PocketAgent/device-derived}"

# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"

case "$CONFIG" in
  FreeRelease) SCHEME="PocketAgentFreeRelease" ;;
  FreeDev)     SCHEME="PocketAgent" ;;
  PaidRelease) SCHEME="PocketAgentPaid" ;;
esac

echo "==> Generating PocketAgent.xcodeproj via XcodeGen"
"${SCRIPT_DIR}/generate.sh"

# Use an actively connected device's UDID as xcodebuild destination when available;
# otherwise fall back to generic/platform=iOS so an offline paired device (e.g. a
# phone away from home during --all) never aborts xcodebuild before devicectl can
# install onto other reachable devices.
CONNECTED_UDID=""
for entry in "${RESOLVED_DEVICES[@]}"; do
  IFS=$'\t' read -r _ID _UDID _NAME _TRANSPORT _TUNNEL <<< "$entry"
  if [[ "$_TUNNEL" == "connected" && -n "$_UDID" ]]; then
    CONNECTED_UDID="$_UDID"
    break
  fi
done
if [[ -n "$CONNECTED_UDID" ]]; then
  DESTINATION="id=${CONNECTED_UDID}"
else
  DESTINATION="generic/platform=iOS"
fi

BUILD_ARGS=(
  -project "${IOS_DIR}/PocketAgent.xcodeproj"
  -scheme "${SCHEME}"
  -configuration "${CONFIG}"
  -destination "${DESTINATION}"
  -derivedDataPath "${DERIVED_DIR}"
  -allowProvisioningUpdates
  "DEVELOPMENT_TEAM=${TEAM_ID}"
  "POCKETAGENT_GIT_SHA=${POCKETAGENT_GIT_SHA}"
  "POCKETAGENT_BUILD_TIME=${POCKETAGENT_BUILD_TIME}"
)

BUNDLE_ID="com.shifamily.pocketagent"
if [[ -n "$BUNDLE_ID_OVERRIDE" ]]; then
  BUNDLE_ID="$BUNDLE_ID_OVERRIDE"
  BUILD_ARGS+=("PRODUCT_BUNDLE_IDENTIFIER=${BUNDLE_ID}")
fi

echo "==> Building ${SCHEME} (${CONFIG}, team=${TEAM_ID}, bundle=${BUNDLE_ID}, dest=${DESTINATION}, sha=${POCKETAGENT_GIT_SHA}, built=${POCKETAGENT_BUILD_TIME})"
xcodebuild "${BUILD_ARGS[@]}" build

APP_PATH="${DERIVED_DIR}/Build/Products/${CONFIG}-iphoneos/PocketAgent.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "error: expected built app not found at ${APP_PATH}" >&2
  exit 1
fi

SUCCEEDED=()
FAILED=()
for entry in "${RESOLVED_DEVICES[@]}"; do
  IFS=$'\t' read -r DEV_ID _DEV_UDID DEV_NAME DEV_TRANSPORT _DEV_TUNNEL <<< "$entry"
  echo "==> Installing onto ${DEV_NAME} (${DEV_TRANSPORT})..."
  if xcrun devicectl device install app --device "$DEV_ID" "$APP_PATH"; then
    SUCCEEDED+=("${DEV_NAME}")
    if [[ "$LAUNCH" == "1" ]]; then
      echo "==> Launching ${BUNDLE_ID} on ${DEV_NAME} (no debugger attached)..."
      xcrun devicectl device process launch --device "$DEV_ID" "$BUNDLE_ID" || \
        echo "note: app installed cleanly; unlock ${DEV_NAME} (or trust Personal Team in Settings -> VPN & Device Management) to launch."
    fi
  else
    echo "warning: failed to install onto ${DEV_NAME} (${DEV_TRANSPORT}) — device may be offline, asleep, or locked." >&2
    FAILED+=("${DEV_NAME}")
  fi
done

echo "==> Install summary (${CONFIG}): ${#SUCCEEDED[@]} succeeded, ${#FAILED[@]} failed."
if [[ "${#SUCCEEDED[@]}" -gt 0 ]]; then
  printf '  - ok: %s\n' "${SUCCEEDED[@]}"
fi
if [[ "${#FAILED[@]}" -gt 0 ]]; then
  printf '  - failed: %s\n' "${FAILED[@]}" >&2
  if [[ "$ALLOW_PARTIAL" == "1" && "${#SUCCEEDED[@]}" -gt 0 ]]; then
    echo "note: --allow-partial set and at least one device succeeded; exiting 0."
  else
    exit 1
  fi
fi

echo "==> Done! Installed ${CONFIG} build (${APP_PATH})."
