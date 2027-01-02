#!/usr/bin/env bash
# Build (or reuse cached) PocketAgent Android APKs inside a headless Docker SDK container
# (or locally when `--local` is passed).
#
# Designed for Bamboo CI (including Docker-outside-of-Docker agents where host bind-mount
# paths differ from the runner container): streams `apps/android/` into an ephemeral
# container via `tar | docker cp`, persists Gradle caches in a named Docker volume, and
# copies built APKs + JUnit XML test reports back out via `docker cp`.
#
# Usage:
#   scripts/build-android.sh                      # auto: signed release if keystore env vars set, else debug APK
#   scripts/build-android.sh --mode debug         # always build installable debug APK(s)
#   scripts/build-android.sh --mode release       # require POCKETAGENT_KEYSTORE_* and build signed release APK(s)
#   scripts/build-android.sh --mode unsigned      # unsigned release APK(s) smoke build (not directly installable)
#   scripts/build-android.sh --aab                # also produce .aab bundles (release/unsigned modes)
#   scripts/build-android.sh --skip-wear          # skip Wear OS APK in debug mode
#   scripts/build-android.sh --skip-tests         # skip `:core:test` and `:app:testDebugUnitTest`
#   scripts/build-android.sh --force              # ignore content-hash cache and rebuild
#   scripts/build-android.sh --dry-run            # print resolved mode, version, hash, and cache status
#   scripts/build-android.sh --local              # use local JDK + Android SDK (./gradlew) instead of Docker
#   scripts/build-android.sh --out-dir DIR        # artifact output dir (default: ./android-artifacts)
#   scripts/build-android.sh --junit-dir DIR      # JUnit XML output dir (default: ./test-reports)
#   scripts/build-android.sh --version-code N     # override Android versionCode (default: $bamboo_buildNumber or 1)
#   scripts/build-android.sh --version-name VER   # override Android versionName (default: root package.json version)
#
# Outputs:
#   <out-dir>/pocketagent-<ver>-<code>-<debug|release|unsigned>.apk
#   <out-dir>/pocketagent-wear-<ver>-<code>-<debug|release|unsigned>.apk   (unless --skip-wear in debug mode)
#   <out-dir>/SHA256SUMS.txt
#   <junit-dir>/android-core-TEST-*.xml                                   (unless --skip-tests)
#   <junit-dir>/android-app-TEST-*.xml                                    (unless --skip-tests)
#
# Signing (strictly via env vars; never pass secrets on CLI args or bake into images):
#   POCKETAGENT_KEYSTORE_PATH      Path to release .jks/.keystore outside the git repo
#   POCKETAGENT_KEYSTORE_BASE64    Base64-encoded release keystore (alternative to _PATH, ideal for Bamboo secrets)
#   POCKETAGENT_KEYSTORE_PASSWORD  Keystore password
#   POCKETAGENT_KEY_ALIAS          Signing key alias
#   POCKETAGENT_KEY_PASSWORD       Key password (optional; defaults to POCKETAGENT_KEYSTORE_PASSWORD)
#
# Optional Bamboo env var fallbacks (automatically mapped if POCKETAGENT_* is unset):
#   bamboo_POCKETAGENT_KEYSTORE_PATH, bamboo_POCKETAGENT_KEYSTORE_BASE64_SECRET,
#   bamboo_POCKETAGENT_KEYSTORE_BASE64, bamboo_POCKETAGENT_KEYSTORE_PASSWORD,
#   bamboo_POCKETAGENT_KEY_ALIAS, bamboo_POCKETAGENT_KEY_PASSWORD,
#   bamboo_POCKETAGENT_RELEASE_MINIFY, bamboo_POCKETAGENT_FCM_{APP_ID,API_KEY,PROJECT_ID,SENDER_ID}
#
# Optional cache/container overrides:
#   PA_ANDROID_OUT_DIR             Default output directory (./android-artifacts)
#   PA_ANDROID_JUNIT_DIR           Default JUnit directory (./test-reports)
#   PA_ANDROID_CACHE_DIR           Local content-hash artifact cache ($HOME/.cache/pocketagent-android)
#   PA_ANDROID_BUILDER_IMAGE       Prebuilt builder image tag (skips local docker build)
#   PA_ANDROID_GRADLE_VOLUME       Named Docker volume for Gradle cache (pocketagent-android-gradle-cache)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
android_dir="${repo_root}/apps/android"
dockerfile="${repo_root}/docker/Dockerfile.android-builder"

mode="auto"
build_aab=0
skip_wear=0
skip_tests=0
force=0
dry_run=0
use_local=0
out_dir="${PA_ANDROID_OUT_DIR:-${repo_root}/android-artifacts}"
junit_dir="${PA_ANDROID_JUNIT_DIR:-${repo_root}/test-reports}"
cache_root="${PA_ANDROID_CACHE_DIR:-${HOME}/.cache/pocketagent-android}"
gradle_volume="${PA_ANDROID_GRADLE_VOLUME:-pocketagent-android-gradle-cache}"
explicit_version_code=""
version_name="${POCKETAGENT_VERSION_NAME:-}"

usage() {
    sed -n '10,27p' "$0" | sed 's/^# \{0,1\}//' >&2
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --mode)
            mode="${2:?--mode requires auto|debug|release|unsigned}"
            case "$mode" in
                auto | debug | release | unsigned) ;;
                *)
                    echo "error: --mode must be auto, debug, release, or unsigned (got: $mode)" >&2
                    exit 2
                    ;;
            esac
            shift 2
            ;;
        --aab) build_aab=1; shift ;;
        --skip-wear) skip_wear=1; shift ;;
        --skip-tests) skip_tests=1; shift ;;
        --force) force=1; shift ;;
        --dry-run) dry_run=1; shift ;;
        --local) use_local=1; shift ;;
        --out-dir) out_dir="${2:?--out-dir needs a value}"; shift 2 ;;
        --junit-dir) junit_dir="${2:?--junit-dir needs a value}"; shift 2 ;;
        --version-code) explicit_version_code="${2:?--version-code needs a value}"; shift 2 ;;
        --version-name) version_name="${2:?--version-name needs a value}"; shift 2 ;;
        -h | --help) usage; exit 0 ;;
        *)
            echo "error: unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

# Guard repo invariant: apps/android/ must never contain a package.json.
if [[ -n "$(find "$android_dir" -maxdepth 4 -name package.json -not -path '*/build/*' -print -quit)" ]]; then
    echo "error: unexpected package.json found under apps/android/." >&2
    exit 1
fi

# Map Bamboo plan/global variables when POCKETAGENT_* equivalents are unset.
: "${POCKETAGENT_KEYSTORE_PATH:=${bamboo_POCKETAGENT_KEYSTORE_PATH:-}}"
: "${POCKETAGENT_KEYSTORE_BASE64:=${bamboo_POCKETAGENT_KEYSTORE_BASE64_SECRET:-${bamboo_POCKETAGENT_KEYSTORE_BASE64:-}}}"
: "${POCKETAGENT_KEYSTORE_PASSWORD:=${bamboo_POCKETAGENT_KEYSTORE_PASSWORD:-}}"
: "${POCKETAGENT_KEY_ALIAS:=${bamboo_POCKETAGENT_KEY_ALIAS:-}}"
: "${POCKETAGENT_KEY_PASSWORD:=${bamboo_POCKETAGENT_KEY_PASSWORD:-${POCKETAGENT_KEYSTORE_PASSWORD}}}"
: "${POCKETAGENT_RELEASE_MINIFY:=${bamboo_POCKETAGENT_RELEASE_MINIFY:-false}}"
: "${POCKETAGENT_FCM_APP_ID:=${bamboo_POCKETAGENT_FCM_APP_ID:-}}"
: "${POCKETAGENT_FCM_API_KEY:=${bamboo_POCKETAGENT_FCM_API_KEY:-}}"
: "${POCKETAGENT_FCM_PROJECT_ID:=${bamboo_POCKETAGENT_FCM_PROJECT_ID:-}}"
: "${POCKETAGENT_FCM_SENDER_ID:=${bamboo_POCKETAGENT_FCM_SENDER_ID:-}}"

has_keystore_input=0
if [[ -n "$POCKETAGENT_KEYSTORE_PATH" || -n "$POCKETAGENT_KEYSTORE_BASE64" ]]; then
    has_keystore_input=1
fi
has_signing_creds=0
if [[ "$has_keystore_input" -eq 1 && -n "$POCKETAGENT_KEYSTORE_PASSWORD" && -n "$POCKETAGENT_KEY_ALIAS" ]]; then
    has_signing_creds=1
fi

if [[ "$mode" == "auto" ]]; then
    if [[ "$has_signing_creds" -eq 1 ]]; then
        mode="release"
    else
        mode="debug"
    fi
fi

if [[ "$mode" == "release" && "$has_signing_creds" -eq 0 ]]; then
    echo "error: --mode release requires POCKETAGENT_KEYSTORE_PATH (or POCKETAGENT_KEYSTORE_BASE64), POCKETAGENT_KEYSTORE_PASSWORD, and POCKETAGENT_KEY_ALIAS." >&2
    exit 1
fi

if [[ "$build_aab" -eq 1 && "$mode" == "debug" ]]; then
    echo "error: --aab is only supported for release or unsigned modes (got: debug)." >&2
    exit 2
fi

if [[ -z "$version_name" && -f "${repo_root}/package.json" ]]; then
    version_name="$(node -p "require('${repo_root}/package.json').version" 2>/dev/null || true)"
fi
version_name="${version_name:-0.1.0}"

# PA-464: Resolve 7-char git SHA (fallback "dev") and UTC build timestamp on the host
# because the Docker build container receives apps/android via tar without `.git`.
explicit_git_sha="${POCKETAGENT_GIT_SHA:-}"
explicit_build_time="${POCKETAGENT_BUILD_TIME:-}"
git_sha="${explicit_git_sha:-${bamboo_repository_revision_number:-}}"
if [[ -z "$git_sha" ]] && command -v git >/dev/null 2>&1; then
    git_sha="$(git -C "$repo_root" rev-parse --short=7 HEAD 2>/dev/null || true)"
fi
git_sha="$(printf '%s' "$git_sha" | tr -d '[:space:]')"
if [[ "$git_sha" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
    git_sha="$(printf '%s' "${git_sha:0:7}" | tr '[:upper:]' '[:lower:]')"
elif [[ -z "$git_sha" ]]; then
    git_sha="dev"
fi
build_time="${explicit_build_time:-$(date -u '+%Y-%m-%d %H:%M UTC')}"

version_code="${explicit_version_code:-${POCKETAGENT_VERSION_CODE:-${bamboo_buildNumber:-1}}}"
if [[ ! "$version_code" =~ ^[0-9]+$ || "$version_code" -lt 1 ]]; then
    echo "error: versionCode must be a positive integer (got: $version_code)." >&2
    exit 1
fi

# Temporary workspace for ephemeral secrets/scripts (strictly 0700, outside repo).
tmp_dir=""
container_name=""
cleanup() {
    if [[ -n "$container_name" ]]; then
        docker rm -f "$container_name" >/dev/null 2>&1 || true
    fi
    if [[ -n "$tmp_dir" && -d "$tmp_dir" ]]; then
        rm -rf "$tmp_dir"
    fi
}
trap cleanup EXIT

ensure_tmp_dir() {
    if [[ -z "$tmp_dir" ]]; then
        tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pa-android-build.XXXXXX")"
        chmod 0700 "$tmp_dir"
    fi
}

sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$1"
    fi
}

# Materialize/validate release keystore strictly outside the git repository.
resolved_keystore=""
signing_fingerprint="none"
if [[ "$mode" == "release" ]]; then
    if [[ -n "$POCKETAGENT_KEYSTORE_PATH" ]]; then
        if [[ ! -f "$POCKETAGENT_KEYSTORE_PATH" || ! -r "$POCKETAGENT_KEYSTORE_PATH" ]]; then
            echo "error: POCKETAGENT_KEYSTORE_PATH is missing or unreadable: $POCKETAGENT_KEYSTORE_PATH" >&2
            exit 1
        fi
        resolved_ks_check="$(readlink -f "$POCKETAGENT_KEYSTORE_PATH" 2>/dev/null || echo "$POCKETAGENT_KEYSTORE_PATH")"
        resolved_repo_check="$(readlink -f "$repo_root" 2>/dev/null || echo "$repo_root")"
        case "$resolved_ks_check" in
            "${resolved_repo_check}"/*)
                echo "error: refusing to use a keystore inside the git repository ($resolved_ks_check)." >&2
                exit 1
                ;;
        esac
        resolved_keystore="$resolved_ks_check"
    else
        ensure_tmp_dir
        resolved_keystore="${tmp_dir}/release.jks"
        (umask 077 && printf '%s' "$POCKETAGENT_KEYSTORE_BASE64" | tr -d ' \t\r\n' | base64 -d > "$resolved_keystore")
        if [[ ! -s "$resolved_keystore" ]]; then
            echo "error: decoded POCKETAGENT_KEYSTORE_BASE64 is empty." >&2
            exit 1
        fi
    fi
    signing_fingerprint="$(sha256_file "$resolved_keystore" | cut -c1-16)-$(printf '%s' "$POCKETAGENT_KEY_ALIAS" | sha256sum 2>/dev/null | cut -c1-8 || echo alias)"
fi

# Deterministic SHA-256 over apps/android/** (excluding build outputs & secret files) + Dockerfile.
compute_source_hash() {
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");
      const androidDir = process.argv[1];
      const dockerfile = process.argv[2];
      const skipDirs = new Set(["build", ".gradle", ".kotlin", ".cxx", "captures", ".idea"]);
      const skipFileRe = /(\.jks|\.keystore|\.p12|\.pfx|\.iml)$|^(local|keystore)\.properties$|^google-services\.json$/i;
      const files = [];
      function walk(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.isDirectory()) {
            if (skipDirs.has(ent.name)) continue;
            walk(path.join(dir, ent.name));
          } else if (ent.isFile()) {
            if (skipFileRe.test(ent.name)) continue;
            files.push(path.join(dir, ent.name));
          }
        }
      }
      walk(androidDir);
      const hash = crypto.createHash("sha256");
      for (const f of files) {
        hash.update(path.relative(androidDir, f).split(path.sep).join("/"));
        hash.update("\0");
        hash.update(fs.readFileSync(f));
        hash.update("\0");
      }
      if (fs.existsSync(dockerfile)) {
        hash.update("docker/Dockerfile.android-builder\0");
        hash.update(fs.readFileSync(dockerfile));
        hash.update("\0");
      }
      process.stdout.write(hash.digest("hex"));
    ' "$android_dir" "$dockerfile"
}

source_hash="$(compute_source_hash)"
fcm_fingerprint="nofcm"
if [[ -n "$POCKETAGENT_FCM_APP_ID" || -n "$POCKETAGENT_FCM_API_KEY" || -n "$POCKETAGENT_FCM_PROJECT_ID" || -n "$POCKETAGENT_FCM_SENDER_ID" ]]; then
    fcm_fingerprint="$(printf '%s\0%s\0%s\0%s' "$POCKETAGENT_FCM_APP_ID" "$POCKETAGENT_FCM_API_KEY" "$POCKETAGENT_FCM_PROJECT_ID" "$POCKETAGENT_FCM_SENDER_ID" | sha256sum | cut -c1-12)"
fi

# Deliberately omit implicit bamboo_buildNumber and implicit git SHA from cache_key so
# commits that do not touch apps/android/** skip rebuilding across Bamboo runs.
# Explicit --version-code or explicit POCKETAGENT_GIT_SHA / POCKETAGENT_BUILD_TIME overrides
# DO bust the cache so stamped builds always reflect requested metadata.
vc_key="${explicit_version_code:-auto}"
meta_override_key="auto"
if [[ -n "$explicit_git_sha" || -n "$explicit_build_time" ]]; then
    meta_override_key="$(printf '%s\0%s' "$git_sha" "$build_time" | sha256sum 2>/dev/null | cut -c1-12 || echo override)"
fi
cache_key="${source_hash:0:24}-${mode}-v${version_name}-c${vc_key}-aab${build_aab}-w${skip_wear}-t${skip_tests}-m${POCKETAGENT_RELEASE_MINIFY}-${signing_fingerprint}-${fcm_fingerprint}-${meta_override_key}"
cache_dir="${cache_root}/${cache_key}"

cache_hit=0
if [[ "$force" -eq 0 && -f "${cache_dir}/SHA256SUMS.txt" ]]; then
    cache_hit=1
fi

echo "==> android: mode=${mode} version=${version_name} (code ${version_code}, sha=${git_sha}, built=${build_time}) hash=${source_hash:0:12} tests=$([[ "$skip_tests" -eq 1 ]] && echo skip || echo run) cache=$([[ "$cache_hit" -eq 1 ]] && echo HIT || echo miss)"

if [[ "$dry_run" -eq 1 ]]; then
    echo "    cache_dir: ${cache_dir}"
    echo "    out_dir:   ${out_dir}"
    echo "    junit_dir: ${junit_dir}"
    exit 0
fi

mkdir -p "$out_dir"
if [[ "$skip_tests" -eq 0 ]]; then
    mkdir -p "$junit_dir"
fi

if [[ "$cache_hit" -eq 1 ]]; then
    echo "==> android: apps/android/** unchanged; reusing cached artifacts from ${cache_dir}"
    rm -rf "${out_dir:?}"/*
    cp -f "${cache_dir}"/pocketagent-* "${cache_dir}/SHA256SUMS.txt" "$out_dir/" 2>/dev/null || true
    if [[ "$skip_tests" -eq 0 && -d "${cache_dir}/junit" ]]; then
        rm -f "${junit_dir}"/android-*.xml
        cp -f "${cache_dir}"/junit/android-*.xml "$junit_dir/" 2>/dev/null || true
    fi
    ls -lh "$out_dir"
    exit 0
fi

# Generate the inner build script shared by Docker and local execution.
ensure_tmp_dir
inner_script="${tmp_dir}/pa-android-run.sh"
cat > "$inner_script" <<'INNER_EOF'
#!/usr/bin/env bash
set -uo pipefail

MODE="${PA_INNER_MODE:?}"
BUILD_AAB="${PA_INNER_BUILD_AAB:-0}"
SKIP_WEAR="${PA_INNER_SKIP_WEAR:-0}"
SKIP_TESTS="${PA_INNER_SKIP_TESTS:-0}"
VERSION_NAME="${POCKETAGENT_VERSION_NAME:-0.1.0}"
VERSION_CODE="${POCKETAGENT_VERSION_CODE:-1}"
OUT_DIR="${PA_INNER_OUT_DIR:?}"
JUNIT_DIR="${PA_INNER_JUNIT_DIR:?}"
USE_NO_DAEMON="${PA_INNER_NO_DAEMON:-1}"

if [[ -n "${POCKETAGENT_KEYSTORE_PATH:-}" && "${PA_INNER_CLEANUP_KEYSTORE:-0}" -eq 1 ]]; then
    chmod 0600 "${POCKETAGENT_KEYSTORE_PATH}" 2>/dev/null || true
    trap 'rm -f "${POCKETAGENT_KEYSTORE_PATH}"' EXIT
fi

mkdir -p "$OUT_DIR" "$JUNIT_DIR"
GRADLE_FLAGS=(--console=plain)
if [[ "$USE_NO_DAEMON" -eq 1 ]]; then
    GRADLE_FLAGS+=(--no-daemon)
    export GRADLE_OPTS="${GRADLE_OPTS:+$GRADLE_OPTS }-Dorg.gradle.daemon=false -Dorg.gradle.console=plain"
fi

test_rc=0
if [[ "$SKIP_TESTS" -eq 0 ]]; then
    echo "--> Running Android unit tests (:core:test :app:testDebugUnitTest)"
    ./gradlew "${GRADLE_FLAGS[@]}" :core:test :app:testDebugUnitTest
    test_rc=$?
    for f in core/build/test-results/test/TEST-*.xml; do
        [[ -f "$f" ]] && cp -f "$f" "${JUNIT_DIR}/android-core-$(basename "$f")"
    done
    for f in app/build/test-results/testDebugUnitTest/TEST-*.xml; do
        [[ -f "$f" ]] && cp -f "$f" "${JUNIT_DIR}/android-app-$(basename "$f")"
    done
    if [[ "$test_rc" -ne 0 ]]; then
        echo "error: Android unit tests failed (exit ${test_rc}); skipping APK assembly." >&2
        exit "$test_rc"
    fi
fi

if [[ "$MODE" == "debug" ]]; then
    tasks=(":app:assembleDebug")
    if [[ "$SKIP_WEAR" -eq 0 ]]; then
        tasks+=(":wear:assembleDebug")
    fi
    echo "--> Building Android debug APK(s): ${tasks[*]}"
    ./gradlew "${GRADLE_FLAGS[@]}" "${tasks[@]}" || exit $?
    cp -f app/build/outputs/apk/debug/app-debug.apk "${OUT_DIR}/pocketagent-${VERSION_NAME}-${VERSION_CODE}-debug.apk"
    if [[ "$SKIP_WEAR" -eq 0 ]]; then
        cp -f wear/build/outputs/apk/debug/wear-debug.apk "${OUT_DIR}/pocketagent-wear-${VERSION_NAME}-${VERSION_CODE}-debug.apk"
    fi
    (
        cd "$OUT_DIR"
        if command -v sha256sum >/dev/null 2>&1; then
            sha256sum pocketagent-*.apk > SHA256SUMS.txt
        else
            shasum -a 256 pocketagent-*.apk > SHA256SUMS.txt
        fi
    )
else
    rel_args=(--skip-tests)
    if [[ "$BUILD_AAB" -eq 0 ]]; then
        rel_args+=(--apk-only)
    fi
    if [[ "$MODE" == "unsigned" ]]; then
        rel_args+=(--unsigned)
    fi
    echo "--> Building Android ${MODE} artifact(s) via apps/android/scripts/build-release.sh ${rel_args[*]}"
    POCKETAGENT_RELEASE_OUT_DIR="$OUT_DIR" \
    POCKETAGENT_GRADLE_CMD="./gradlew" \
        ./scripts/build-release.sh "${rel_args[@]}" || exit $?
fi
INNER_EOF
chmod 0700 "$inner_script"

# Decide runner: Docker (default for CI parity & DooD safety) vs local SDK.
run_in_docker=1
if [[ "$use_local" -eq 1 ]]; then
    run_in_docker=0
elif ! (command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1); then
    run_in_docker=0
fi

stage_out="${tmp_dir}/out"
stage_junit="${tmp_dir}/junit"
mkdir -p "$stage_out" "$stage_junit"

if [[ "$run_in_docker" -eq 1 ]]; then
    if [[ -n "${PA_ANDROID_BUILDER_IMAGE:-}" ]]; then
        builder_image="$PA_ANDROID_BUILDER_IMAGE"
    else
        df_hash="$(sha256_file "$dockerfile" | cut -c1-12)"
        builder_image="pocketagent-android-builder:sdk37-${df_hash}"
        if ! docker image inspect "$builder_image" >/dev/null 2>&1; then
            echo "==> android: building SDK builder image ${builder_image}"
            docker build --progress=plain --platform linux/amd64 -t "$builder_image" - < "$dockerfile"
        else
            echo "==> android: reusing SDK builder image ${builder_image}"
        fi
    fi

    # Write runtime env vars into a 0600 file so secrets never appear in process argv.
    env_file="${tmp_dir}/env"
    (
        umask 077
        {
            printf 'PA_INNER_MODE=%s\n' "$mode"
            printf 'PA_INNER_BUILD_AAB=%s\n' "$build_aab"
            printf 'PA_INNER_SKIP_WEAR=%s\n' "$skip_wear"
            printf 'PA_INNER_SKIP_TESTS=%s\n' "$skip_tests"
            printf 'PA_INNER_OUT_DIR=/work/out\n'
            printf 'PA_INNER_JUNIT_DIR=/work/junit\n'
            printf 'PA_INNER_NO_DAEMON=1\n'
            printf 'POCKETAGENT_VERSION_NAME=%s\n' "$version_name"
            printf 'POCKETAGENT_VERSION_CODE=%s\n' "$version_code"
            printf 'POCKETAGENT_GIT_SHA=%s\n' "$git_sha"
            printf 'POCKETAGENT_BUILD_TIME=%s\n' "$build_time"
            printf 'POCKETAGENT_RELEASE_MINIFY=%s\n' "$POCKETAGENT_RELEASE_MINIFY"
            if [[ "$mode" == "release" ]]; then
                printf 'PA_INNER_CLEANUP_KEYSTORE=1\n'
                printf 'POCKETAGENT_KEYSTORE_PATH=/tmp/pa-release.jks\n'
                printf 'POCKETAGENT_KEYSTORE_PASSWORD=%s\n' "$POCKETAGENT_KEYSTORE_PASSWORD"
                printf 'POCKETAGENT_KEY_ALIAS=%s\n' "$POCKETAGENT_KEY_ALIAS"
                printf 'POCKETAGENT_KEY_PASSWORD=%s\n' "$POCKETAGENT_KEY_PASSWORD"
            fi
            if [[ -n "$POCKETAGENT_FCM_APP_ID" ]]; then printf 'POCKETAGENT_FCM_APP_ID=%s\n' "$POCKETAGENT_FCM_APP_ID"; fi
            if [[ -n "$POCKETAGENT_FCM_API_KEY" ]]; then printf 'POCKETAGENT_FCM_API_KEY=%s\n' "$POCKETAGENT_FCM_API_KEY"; fi
            if [[ -n "$POCKETAGENT_FCM_PROJECT_ID" ]]; then printf 'POCKETAGENT_FCM_PROJECT_ID=%s\n' "$POCKETAGENT_FCM_PROJECT_ID"; fi
            if [[ -n "$POCKETAGENT_FCM_SENDER_ID" ]]; then printf 'POCKETAGENT_FCM_SENDER_ID=%s\n' "$POCKETAGENT_FCM_SENDER_ID"; fi
        } > "$env_file"
    )

    container_name="pa-android-build-$$-$(date +%s)"
    docker create \
        --name "$container_name" \
        --platform linux/amd64 \
        --volume "${gradle_volume}:/root/.gradle" \
        --env-file "$env_file" \
        -w /work/apps/android \
        "$builder_image" \
        bash /tmp/pa-android-run.sh >/dev/null

    # Stream source in via tar (works identically in Docker-outside-of-Docker CI).
    tar -C "$repo_root" \
        --exclude='apps/android/build' \
        --exclude='apps/android/*/build' \
        --exclude='apps/android/.gradle' \
        --exclude='apps/android/.kotlin' \
        --exclude='apps/android/.cxx' \
        --exclude='apps/android/captures' \
        --exclude='apps/android/.idea' \
        --exclude='apps/android/local.properties' \
        --exclude='apps/android/keystore.properties' \
        --exclude='apps/android/google-services.json' \
        --exclude='apps/android/*/google-services.json' \
        --exclude='*.jks' \
        --exclude='*.keystore' \
        --exclude='*.p12' \
        --exclude='*.pfx' \
        -cf - apps/android package.json | docker cp - "${container_name}:/work"

    docker cp "$inner_script" "${container_name}:/tmp/pa-android-run.sh"
    if [[ "$mode" == "release" ]]; then
        docker cp "$resolved_keystore" "${container_name}:/tmp/pa-release.jks"
    fi

    # Remove host env file as soon as docker create has ingested it.
    rm -f "$env_file"

    build_rc=0
    docker start -a "$container_name" || build_rc=$?

    # Always extract JUnit XML reports (even on test failure) so Bamboo parses failing tests.
    if [[ "$skip_tests" -eq 0 ]]; then
        docker cp "${container_name}:/work/junit/." "$stage_junit/" >/dev/null 2>&1 || true
        rm -f "${junit_dir}"/android-*.xml
        cp -f "${stage_junit}"/android-*.xml "$junit_dir/" 2>/dev/null || true
    fi

    if [[ "$build_rc" -ne 0 ]]; then
        exit "$build_rc"
    fi

    docker cp "${container_name}:/work/out/." "$stage_out/"
else
    if ! command -v java >/dev/null 2>&1 || [[ -z "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" ]]; then
        echo "error: Docker is unavailable (or --local was set), and local java + ANDROID_HOME/ANDROID_SDK_ROOT were not found." >&2
        exit 1
    fi
    echo "==> android: running locally with ANDROID_HOME=${ANDROID_HOME:-${ANDROID_SDK_ROOT}}"
    build_rc=0
    (
        cd "$android_dir"
        export PA_INNER_MODE="$mode"
        export PA_INNER_BUILD_AAB="$build_aab"
        export PA_INNER_SKIP_WEAR="$skip_wear"
        export PA_INNER_SKIP_TESTS="$skip_tests"
        export PA_INNER_OUT_DIR="$stage_out"
        export PA_INNER_JUNIT_DIR="$stage_junit"
        export PA_INNER_NO_DAEMON=0
        export PA_INNER_CLEANUP_KEYSTORE=0
        export POCKETAGENT_VERSION_NAME="$version_name"
        export POCKETAGENT_VERSION_CODE="$version_code"
        export POCKETAGENT_GIT_SHA="$git_sha"
        export POCKETAGENT_BUILD_TIME="$build_time"
        export POCKETAGENT_RELEASE_MINIFY
        if [[ "$mode" == "release" ]]; then
            export POCKETAGENT_KEYSTORE_PATH="$resolved_keystore"
            export POCKETAGENT_KEYSTORE_PASSWORD
            export POCKETAGENT_KEY_ALIAS
            export POCKETAGENT_KEY_PASSWORD
        fi
        export POCKETAGENT_FCM_APP_ID POCKETAGENT_FCM_API_KEY POCKETAGENT_FCM_PROJECT_ID POCKETAGENT_FCM_SENDER_ID
        bash "$inner_script"
    ) || build_rc=$?

    if [[ "$skip_tests" -eq 0 ]]; then
        rm -f "${junit_dir}"/android-*.xml
        cp -f "${stage_junit}"/android-*.xml "$junit_dir/" 2>/dev/null || true
    fi
    if [[ "$build_rc" -ne 0 ]]; then
        exit "$build_rc"
    fi
fi

# Publish to out_dir and update content-hash cache atomically.
rm -rf "${out_dir:?}"/*
cp -f "${stage_out}"/* "$out_dir/"

cache_tmp="${tmp_dir}/cache-stage"
mkdir -p "${cache_tmp}"
cp -f "${stage_out}"/* "${cache_tmp}/"
if [[ "$skip_tests" -eq 0 ]] && ls "${stage_junit}"/android-*.xml >/dev/null 2>&1; then
    mkdir -p "${cache_tmp}/junit"
    cp -f "${stage_junit}"/android-*.xml "${cache_tmp}/junit/"
fi
mkdir -p "$cache_root"
rm -rf "$cache_dir"
cp -R "$cache_tmp" "$cache_dir"

echo "==> android: artifacts written to ${out_dir} (cached at ${cache_dir})"
ls -lh "$out_dir"
cat "${out_dir}/SHA256SUMS.txt"
