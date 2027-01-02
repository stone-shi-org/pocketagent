#!/usr/bin/env bash
set -euo pipefail

# Repeatable signed Release APK & Android App Bundle (AAB) build pipeline for PocketAgent Android.
#
# Reads keystore path and signing passwords STRICTLY from environment variables —
# never commit .jks/.keystore files or secrets to git, and never pass secrets on CLI args.
#
# Required env vars (for signed builds — the default):
#   POCKETAGENT_KEYSTORE_PATH      Absolute path to release .jks/.keystore outside the git repo
#   POCKETAGENT_KEYSTORE_PASSWORD  Keystore password
#   POCKETAGENT_KEY_ALIAS          Signing key alias
#   POCKETAGENT_KEY_PASSWORD       Key password (optional; defaults to POCKETAGENT_KEYSTORE_PASSWORD)
#
# Optional env vars:
#   POCKETAGENT_VERSION_CODE       Positive integer versionCode (default: 1)
#   POCKETAGENT_VERSION_NAME       Semver versionName (default: root package.json version or 0.1.0)
#   POCKETAGENT_GIT_SHA            7-char git SHA override (default: git rev-parse --short=7 HEAD, fallback "dev")
#   POCKETAGENT_BUILD_TIME         UTC build timestamp override (default: "YYYY-MM-DD HH:mm UTC")
#   POCKETAGENT_RELEASE_MINIFY     "true" to enable R8 minification (default: false)
#   POCKETAGENT_RELEASE_OUT_DIR    Output directory (default: apps/android/build/release)
#   POCKETAGENT_GRADLE_CMD         Gradle command override (auto-detects ./gradlew or android-gradle)
#
# Usage:
#   POCKETAGENT_KEYSTORE_PATH=/secure/pocketagent-release.jks \
#   POCKETAGENT_KEYSTORE_PASSWORD='...' \
#   POCKETAGENT_KEY_ALIAS=pocketagent \
#   POCKETAGENT_KEY_PASSWORD='...' \
#     ./scripts/build-release.sh
#
#   ./scripts/build-release.sh --apk-only
#   ./scripts/build-release.sh --aab-only
#   ./scripts/build-release.sh --unsigned --apk-only   # CI/smoke check without keystore

BUILD_APK=1
BUILD_AAB=1
UNSIGNED=0
SKIP_TESTS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apk-only)
      BUILD_APK=1
      BUILD_AAB=0
      shift
      ;;
    --aab-only)
      BUILD_APK=0
      BUILD_AAB=1
      shift
      ;;
    --unsigned)
      UNSIGNED=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    -h|--help)
      sed -n '3,31p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(git -C "${ANDROID_DIR}" rev-parse --show-toplevel 2>/dev/null || (cd "${ANDROID_DIR}/../.." && pwd))"
OUT_DIR="${POCKETAGENT_RELEASE_OUT_DIR:-${ANDROID_DIR}/build/release}"

# Resolve versionName default from repo root package.json (read-only) if unset.
if [[ -z "${POCKETAGENT_VERSION_NAME:-}" && -f "${REPO_ROOT}/package.json" ]]; then
  PKG_VER="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/package.json" | head -n 1 || true)"
  if [[ -n "${PKG_VER}" ]]; then
    export POCKETAGENT_VERSION_NAME="${PKG_VER}"
  fi
fi
VERSION_NAME="${POCKETAGENT_VERSION_NAME:-0.1.0}"
VERSION_CODE="${POCKETAGENT_VERSION_CODE:-1}"

if [[ ! "${VERSION_CODE}" =~ ^[0-9]+$ || "${VERSION_CODE}" -lt 1 ]]; then
  echo "error: POCKETAGENT_VERSION_CODE must be a positive integer (got: ${VERSION_CODE})." >&2
  exit 1
fi
export POCKETAGENT_VERSION_CODE="${VERSION_CODE}"
export POCKETAGENT_VERSION_NAME="${VERSION_NAME}"

# PA-464: Populate 7-char git SHA and UTC build timestamp automatically if unset.
GIT_SHA="${POCKETAGENT_GIT_SHA:-${bamboo_repository_revision_number:-}}"
if [[ -z "${GIT_SHA}" ]] && command -v git >/dev/null 2>&1; then
  GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short=7 HEAD 2>/dev/null || true)"
fi
GIT_SHA="$(printf '%s' "${GIT_SHA}" | tr -d '[:space:]')"
if [[ "${GIT_SHA}" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  GIT_SHA="$(printf '%s' "${GIT_SHA:0:7}" | tr '[:upper:]' '[:lower:]')"
elif [[ -z "${GIT_SHA}" ]]; then
  GIT_SHA="dev"
fi
BUILD_TIME="${POCKETAGENT_BUILD_TIME:-$(date -u '+%Y-%m-%d %H:%M UTC')}"
export POCKETAGENT_GIT_SHA="${GIT_SHA}"
export POCKETAGENT_BUILD_TIME="${BUILD_TIME}"

# Choose Gradle runner: prefer local ./gradlew when JDK + Android SDK exist locally
# so signing env vars stay strictly local and never cross SSH; fall back to android-gradle.
GRADLE_CMD="${POCKETAGENT_GRADLE_CMD:-}"
USING_REMOTE_WRAPPER=0
if [[ -z "${GRADLE_CMD}" ]]; then
  if command -v java >/dev/null 2>&1 && [[ -n "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" || -f "${ANDROID_DIR}/local.properties" ]] && [[ -x "${ANDROID_DIR}/gradlew" ]]; then
    if [[ -d "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/nonexistent}}" ]]; then
      GRADLE_CMD="${ANDROID_DIR}/gradlew"
    fi
  fi
  if [[ -z "${GRADLE_CMD}" ]]; then
    if command -v android-gradle >/dev/null 2>&1; then
      GRADLE_CMD="android-gradle"
      USING_REMOTE_WRAPPER=1
    elif [[ -x "${ANDROID_DIR}/gradlew" ]]; then
      GRADLE_CMD="${ANDROID_DIR}/gradlew"
    else
      echo "error: neither local Android SDK + ./gradlew nor 'android-gradle' wrapper found on PATH." >&2
      exit 1
    fi
  fi
fi

if [[ "${UNSIGNED}" -eq 0 ]]; then
  KEYSTORE_PATH="${POCKETAGENT_KEYSTORE_PATH:-}"
  KEYSTORE_PASS="${POCKETAGENT_KEYSTORE_PASSWORD:-}"
  KEY_ALIAS="${POCKETAGENT_KEY_ALIAS:-}"
  KEY_PASS="${POCKETAGENT_KEY_PASSWORD:-${KEYSTORE_PASS}}"

  if [[ -z "${KEYSTORE_PATH}" || -z "${KEYSTORE_PASS}" || -z "${KEY_ALIAS}" || -z "${KEY_PASS}" ]]; then
    echo "error: signed release build requires signing environment variables:" >&2
    echo "  POCKETAGENT_KEYSTORE_PATH" >&2
    echo "  POCKETAGENT_KEYSTORE_PASSWORD" >&2
    echo "  POCKETAGENT_KEY_ALIAS" >&2
    echo "  POCKETAGENT_KEY_PASSWORD (optional; defaults to keystore password)" >&2
    echo "Never commit keystores or secrets into the repository." >&2
    echo "For an unsigned CI/smoke check, re-run with --unsigned." >&2
    exit 1
  fi

  if [[ ! -f "${KEYSTORE_PATH}" || ! -r "${KEYSTORE_PATH}" ]]; then
    echo "error: POCKETAGENT_KEYSTORE_PATH does not exist or is not readable: ${KEYSTORE_PATH}" >&2
    exit 1
  fi

  # Guard against accidentally placing keystores inside the git repository.
  RESOLVED_KS="$(readlink -f "${KEYSTORE_PATH}" 2>/dev/null || echo "${KEYSTORE_PATH}")"
  RESOLVED_REPO="$(readlink -f "${REPO_ROOT}" 2>/dev/null || echo "${REPO_ROOT}")"
  case "${RESOLVED_KS}" in
    "${RESOLVED_REPO}"/*)
      echo "error: refusing to use a keystore inside the git repository (${RESOLVED_KS})." >&2
      echo "Move the keystore outside the repo (e.g. ~/.secrets/ or a secure volume) so it can never be committed." >&2
      exit 1
      ;;
  esac

  if [[ "${USING_REMOTE_WRAPPER}" -eq 1 ]]; then
    echo "error: signed release builds require local JDK + Android SDK (run directly on homesrv or CI with ./gradlew) so keystore passwords never cross SSH." >&2
    echo "For an unsigned remote smoke build via android-gradle, pass --unsigned." >&2
    exit 1
  fi

  export POCKETAGENT_KEYSTORE_PATH="${RESOLVED_KS}"
  export POCKETAGENT_KEYSTORE_PASSWORD="${KEYSTORE_PASS}"
  export POCKETAGENT_KEY_ALIAS="${KEY_ALIAS}"
  export POCKETAGENT_KEY_PASSWORD="${KEY_PASS}"
else
  # Explicitly scrub signing env vars in --unsigned mode so Gradle produces unsigned release artifacts.
  unset POCKETAGENT_KEYSTORE_PATH POCKETAGENT_KEYSTORE_PASSWORD POCKETAGENT_KEY_ALIAS POCKETAGENT_KEY_PASSWORD
fi

GRADLE_TASKS=()
if [[ "${SKIP_TESTS}" -eq 0 ]]; then
  GRADLE_TASKS+=(":core:test")
fi
if [[ "${BUILD_APK}" -eq 1 ]]; then
  GRADLE_TASKS+=(":app:assembleRelease" ":wear:assembleRelease")
fi
if [[ "${BUILD_AAB}" -eq 1 ]]; then
  GRADLE_TASKS+=(":app:bundleRelease" ":wear:bundleRelease")
fi

MODE_LABEL="signed"
if [[ "${UNSIGNED}" -eq 1 ]]; then
  MODE_LABEL="unsigned"
fi

echo "==> Building PocketAgent Android release (${MODE_LABEL}, v${VERSION_NAME} code ${VERSION_CODE}, sha=${GIT_SHA}, built=${BUILD_TIME})"
echo "    Runner: ${GRADLE_CMD}"
echo "    Tasks:  ${GRADLE_TASKS[*]}"

if [[ "${POCKETAGENT_SKIP_STAGE_RENDERERS:-0}" != "1" && -x "${SCRIPT_DIR}/stage-android-renderers.sh" ]]; then
  "${SCRIPT_DIR}/stage-android-renderers.sh" --if-available
fi

(
  cd "${ANDROID_DIR}"
  "${GRADLE_CMD}" "${GRADLE_TASKS[@]}"
)

mkdir -p "${OUT_DIR}"
COPIED=()

if [[ "${BUILD_APK}" -eq 1 ]]; then
  if [[ "${UNSIGNED}" -eq 1 ]]; then
    APK_SRC="${ANDROID_DIR}/app/build/outputs/apk/release/app-release-unsigned.apk"
    APK_DEST="${OUT_DIR}/pocketagent-${VERSION_NAME}-${VERSION_CODE}-unsigned.apk"
    WEAR_APK_SRC="${ANDROID_DIR}/wear/build/outputs/apk/release/wear-release-unsigned.apk"
    WEAR_APK_DEST="${OUT_DIR}/pocketagent-wear-${VERSION_NAME}-${VERSION_CODE}-unsigned.apk"
  else
    APK_SRC="${ANDROID_DIR}/app/build/outputs/apk/release/app-release.apk"
    APK_DEST="${OUT_DIR}/pocketagent-${VERSION_NAME}-${VERSION_CODE}-release.apk"
    WEAR_APK_SRC="${ANDROID_DIR}/wear/build/outputs/apk/release/wear-release.apk"
    WEAR_APK_DEST="${OUT_DIR}/pocketagent-wear-${VERSION_NAME}-${VERSION_CODE}-release.apk"
  fi
  if [[ ! -f "${APK_SRC}" ]]; then
    echo "error: expected release APK not found at ${APK_SRC}" >&2
    exit 1
  fi
  if [[ ! -f "${WEAR_APK_SRC}" ]]; then
    echo "error: expected release Wear APK not found at ${WEAR_APK_SRC}" >&2
    exit 1
  fi
  cp -f "${APK_SRC}" "${APK_DEST}"
  cp -f "${WEAR_APK_SRC}" "${WEAR_APK_DEST}"
  COPIED+=("${APK_DEST}" "${WEAR_APK_DEST}")

  if [[ "${UNSIGNED}" -eq 0 ]]; then
    APKSIGNER="$(command -v apksigner 2>/dev/null || true)"
    if [[ -n "${APKSIGNER}" ]]; then
      echo "==> Verifying phone and Wear APK signatures via apksigner"
      PHONE_CERT="$("${APKSIGNER}" verify --print-certs "${APK_DEST}" | grep -i 'certificate SHA-256 digest:' || true)"
      WEAR_CERT="$("${APKSIGNER}" verify --print-certs "${WEAR_APK_DEST}" | grep -i 'certificate SHA-256 digest:' || true)"
      if [[ -z "${PHONE_CERT}" || "${PHONE_CERT}" != "${WEAR_CERT}" ]]; then
        echo "error: phone and Wear APKs do not share the same release signing certificate." >&2
        exit 1
      fi
    fi
  fi
fi

if [[ "${BUILD_AAB}" -eq 1 ]]; then
  AAB_SRC="${ANDROID_DIR}/app/build/outputs/bundle/release/app-release.aab"
  WEAR_AAB_SRC="${ANDROID_DIR}/wear/build/outputs/bundle/release/wear-release.aab"
  if [[ "${UNSIGNED}" -eq 1 ]]; then
    AAB_DEST="${OUT_DIR}/pocketagent-${VERSION_NAME}-${VERSION_CODE}-unsigned.aab"
    WEAR_AAB_DEST="${OUT_DIR}/pocketagent-wear-${VERSION_NAME}-${VERSION_CODE}-unsigned.aab"
  else
    AAB_DEST="${OUT_DIR}/pocketagent-${VERSION_NAME}-${VERSION_CODE}-release.aab"
    WEAR_AAB_DEST="${OUT_DIR}/pocketagent-wear-${VERSION_NAME}-${VERSION_CODE}-release.aab"
  fi
  if [[ ! -f "${AAB_SRC}" ]]; then
    echo "error: expected release AAB not found at ${AAB_SRC}" >&2
    exit 1
  fi
  if [[ ! -f "${WEAR_AAB_SRC}" ]]; then
    echo "error: expected release Wear AAB not found at ${WEAR_AAB_SRC}" >&2
    exit 1
  fi
  cp -f "${AAB_SRC}" "${AAB_DEST}"
  cp -f "${WEAR_AAB_SRC}" "${WEAR_AAB_DEST}"
  COPIED+=("${AAB_DEST}" "${WEAR_AAB_DEST}")
fi

if [[ "${#COPIED[@]}" -gt 0 ]]; then
  SHA_FILE="${OUT_DIR}/SHA256SUMS.txt"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "${OUT_DIR}" && sha256sum "${COPIED[@]##*/}" > "${SHA_FILE}")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "${OUT_DIR}" && shasum -a 256 "${COPIED[@]##*/}" > "${SHA_FILE}")
  fi
  echo "==> Release artifacts ready in ${OUT_DIR}:"
  for f in "${COPIED[@]}"; do
    ls -lh "${f}"
  done
  if [[ -f "${SHA_FILE}" ]]; then
    echo "==> Checksums (${SHA_FILE}):"
    cat "${SHA_FILE}"
  fi
fi
