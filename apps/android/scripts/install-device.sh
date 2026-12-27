#!/usr/bin/env bash
set -euo pipefail

# Build and install PocketAgent Android onto a physical Android phone, foldable,
# tablet, or emulator over Wi-Fi (Android Wireless Debugging) or USB using
# `android install` (fast delta install) or `adb install -r`.
#
# Usage:
#   ./scripts/install-device.sh --list
#   ./scripts/install-device.sh --pair 192.168.1.50:37099
#   ./scripts/install-device.sh --connect 192.168.1.50:42123
#   ./scripts/install-device.sh --device 192.168.1.50:42123
#   ./scripts/install-device.sh --device emulator-5554
#   ./scripts/install-device.sh --all
#   ./scripts/install-device.sh --apk apps/android/build/release/pocketagent-0.1.0-1-release.apk --device <serial>
#
# Options:
#   --list                  List connected USB / Wi-Fi devices and exit
#   --pair <host:port>      Pair an Android 11+ Wireless Debugging device (adb pair)
#   --connect <host:port>   Connect to an already-paired Wi-Fi ADB endpoint (adb connect)
#   --device <serial>       Target device serial (auto-selected if exactly 1 online device)
#   --all                   Install onto every connected online device
#   --apk <path>            Install a specific APK file (skips Gradle build)
#   --variant debug|release APK variant to build/install when --apk is omitted (default: debug)
#   --no-build              Skip Gradle build and use the existing APK on disk
#   --use-adb               Force `adb install -r` instead of `android install`
#   --no-launch             Install without launching MainActivity
#   -h, --help              Show this help text

LIST_ONLY=0
PAIR_ADDR=""
CONNECT_ADDR=""
DEVICE_SERIAL=""
INSTALL_ALL=0
APK_PATH=""
VARIANT="debug"
DO_BUILD=1
FORCE_ADB=0
LAUNCH=1
PACKAGE_ID="com.shifamily.pocketagent"
MAIN_ACTIVITY="com.shifamily.pocketagent/.MainActivity"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      shift
      ;;
    --pair)
      PAIR_ADDR="${2:-}"
      if [[ -z "${PAIR_ADDR}" ]]; then
        echo "error: --pair requires <host:port> from Android Wireless Debugging." >&2
        exit 1
      fi
      shift 2
      ;;
    --connect)
      CONNECT_ADDR="${2:-}"
      if [[ -z "${CONNECT_ADDR}" ]]; then
        echo "error: --connect requires <host:port> from Android Wireless Debugging." >&2
        exit 1
      fi
      shift 2
      ;;
    --device)
      DEVICE_SERIAL="${2:-}"
      if [[ -z "${DEVICE_SERIAL}" ]]; then
        echo "error: --device requires a device serial or host:port." >&2
        exit 1
      fi
      shift 2
      ;;
    --all)
      INSTALL_ALL=1
      shift
      ;;
    --apk)
      APK_PATH="${2:-}"
      if [[ -z "${APK_PATH}" ]]; then
        echo "error: --apk requires a path to an .apk file." >&2
        exit 1
      fi
      DO_BUILD=0
      shift 2
      ;;
    --variant)
      VARIANT="${2:-}"
      if [[ "${VARIANT}" != "debug" && "${VARIANT}" != "release" ]]; then
        echo "error: --variant must be 'debug' or 'release' (got: ${VARIANT})." >&2
        exit 1
      fi
      shift 2
      ;;
    --no-build)
      DO_BUILD=0
      shift
      ;;
    --use-adb)
      FORCE_ADB=1
      shift
      ;;
    --no-launch)
      LAUNCH=0
      shift
      ;;
    -h|--help)
      sed -n '3,29p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if ! command -v adb >/dev/null 2>&1; then
  echo "error: 'adb' not found on PATH." >&2
  exit 1
fi

if [[ -n "${PAIR_ADDR}" ]]; then
  echo "==> Pairing with Android Wireless Debugging device at ${PAIR_ADDR}"
  if [[ -n "${ANDROID_PAIRING_CODE:-}" ]]; then
    adb pair "${PAIR_ADDR}" "${ANDROID_PAIRING_CODE}"
  else
    adb pair "${PAIR_ADDR}"
  fi
  if [[ "${LIST_ONLY}" -eq 1 ]]; then
    adb devices -l
    exit 0
  fi
  if [[ -z "${CONNECT_ADDR}" && -z "${DEVICE_SERIAL}" && "${INSTALL_ALL}" -eq 0 && -z "${APK_PATH}" ]]; then
    echo "Paired. Now run --connect <host:connect-port> (shown under Wireless Debugging) to install."
    exit 0
  fi
fi

if [[ -n "${CONNECT_ADDR}" ]]; then
  echo "==> Connecting over Wi-Fi ADB to ${CONNECT_ADDR}"
  adb connect "${CONNECT_ADDR}"
  if [[ -z "${DEVICE_SERIAL}" && "${INSTALL_ALL}" -eq 0 ]]; then
    DEVICE_SERIAL="${CONNECT_ADDR}"
  fi
fi

if [[ "${LIST_ONLY}" -eq 1 ]]; then
  echo "==> Connected Android devices (USB & Wi-Fi):"
  adb devices -l
  exit 0
fi

if [[ "${INSTALL_ALL}" -eq 1 && -n "${DEVICE_SERIAL}" ]]; then
  echo "error: use either --device <serial> or --all, not both." >&2
  exit 1
fi

# Resolve connected online devices from `adb devices`.
ONLINE_DEVICES=()
while IFS= read -r serial; do
  [[ -n "${serial}" ]] && ONLINE_DEVICES+=("${serial}")
done < <(adb devices | awk 'NR > 1 && $2 == "device" { print $1 }')

if [[ "${#ONLINE_DEVICES[@]}" -eq 0 ]]; then
  echo "error: no online Android devices found." >&2
  echo "Connect via USB debugging or run: $0 --connect <ip:port>" >&2
  exit 1
fi

TARGET_DEVICES=()
if [[ "${INSTALL_ALL}" -eq 1 ]]; then
  TARGET_DEVICES=("${ONLINE_DEVICES[@]}")
elif [[ -n "${DEVICE_SERIAL}" ]]; then
  FOUND=0
  for d in "${ONLINE_DEVICES[@]}"; do
    if [[ "${d}" == "${DEVICE_SERIAL}" ]]; then
      FOUND=1
      break
    fi
  done
  if [[ "${FOUND}" -eq 0 ]]; then
    echo "error: device '${DEVICE_SERIAL}' is not online. Connected devices:" >&2
    printf '  - %s\n' "${ONLINE_DEVICES[@]}" >&2
    exit 1
  fi
  TARGET_DEVICES=("${DEVICE_SERIAL}")
elif [[ "${#ONLINE_DEVICES[@]}" -eq 1 ]]; then
  TARGET_DEVICES=("${ONLINE_DEVICES[0]}")
  echo "==> Auto-selected device: ${TARGET_DEVICES[0]}"
else
  echo "error: multiple online devices found. Specify --device <serial> or --all:" >&2
  printf '  - %s\n' "${ONLINE_DEVICES[@]}" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -z "${APK_PATH}" ]]; then
  if [[ "${VARIANT}" == "debug" ]]; then
    if [[ "${DO_BUILD}" -eq 1 ]]; then
      GRADLE_CMD="${POCKETAGENT_GRADLE_CMD:-}"
      if [[ -z "${GRADLE_CMD}" ]]; then
        if command -v android-gradle >/dev/null 2>&1; then
          GRADLE_CMD="android-gradle"
        else
          GRADLE_CMD="${ANDROID_DIR}/gradlew"
        fi
      fi
      echo "==> Building debug APK via ${GRADLE_CMD}"
      (cd "${ANDROID_DIR}" && "${GRADLE_CMD}" :app:assembleDebug)
    fi
    APK_PATH="${ANDROID_DIR}/app/build/outputs/apk/debug/app-debug.apk"
  else
    APK_PATH="${ANDROID_DIR}/app/build/outputs/apk/release/app-release.apk"
  fi
fi

if [[ ! -f "${APK_PATH}" ]]; then
  echo "error: APK not found at ${APK_PATH}" >&2
  if [[ "${VARIANT}" == "release" ]]; then
    echo "Build a signed release APK first with ./scripts/build-release.sh or pass --apk <path>." >&2
  fi
  exit 1
fi

USE_ANDROID_CLI=0
if [[ "${FORCE_ADB}" -eq 0 ]] && command -v android >/dev/null 2>&1; then
  USE_ANDROID_CLI=1
fi

for serial in "${TARGET_DEVICES[@]}"; do
  echo "==> Installing ${APK_PATH} onto ${serial}"
  if [[ "${USE_ANDROID_CLI}" -eq 1 ]]; then
    if ! android install --device="${serial}" --apks="${APK_PATH}"; then
      echo "note: 'android install' failed on ${serial}; falling back to 'adb install -r'" >&2
      adb -s "${serial}" install -r "${APK_PATH}"
    fi
  else
    adb -s "${serial}" install -r "${APK_PATH}"
  fi

  if [[ "${LAUNCH}" -eq 1 ]]; then
    echo "==> Launching ${MAIN_ACTIVITY} on ${serial}"
    adb -s "${serial}" shell am start -W -n "${MAIN_ACTIVITY}"
  fi
done

echo "==> Done! Installed ${PACKAGE_ID} onto ${#TARGET_DEVICES[@]} device(s)."
