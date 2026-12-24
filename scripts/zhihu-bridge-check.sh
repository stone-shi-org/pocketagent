#!/usr/bin/env bash
# Standalone unit-test and typecheck hook for services/zhihu-bridge (PA-344).
#
#   pnpm zhihu-bridge:check
#   bash scripts/zhihu-bridge-check.sh                 # cached npm ci + vitest (JUnit XML) + typecheck
#   bash scripts/zhihu-bridge-check.sh --no-install    # skip npm ci (node_modules already warm)
#   bash scripts/zhihu-bridge-check.sh --force-install # force npm ci ignoring lockfile cache
#
# Wired into `./test.sh` alongside `holder:check` and `helper:windows:check`.
# Emits JUnit XML into `test-reports/zhihu-bridge-junit.xml` so Bamboo's
# `test-reports/*.xml` parser picks up sidecar test results and failures.
#
# Tests run before typecheck and failures are collected rather than aborting
# early, matching `./test.sh`'s JUnit-first invariant.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bridge_dir="${PA_ZHIHU_BRIDGE_DIR:-${repo_root}/services/zhihu-bridge}"
junit_file="${PA_ZHIHU_BRIDGE_JUNIT_FILE:-${repo_root}/test-reports/zhihu-bridge-junit.xml}"

for bin_dir in /usr/local/bin /usr/bin "$HOME/.local/share/pnpm"; do
    if [[ -d "$bin_dir" && ":$PATH:" != *":$bin_dir:"* ]]; then
        export PATH="$bin_dir:$PATH"
    fi
done

install=1
force_install=0

usage() {
    cat >&2 <<'EOF'
Usage: scripts/zhihu-bridge-check.sh [--no-install] [--force-install] [--junit FILE]

  --no-install     Skip frozen-lockfile install (assume node_modules is already populated)
  --force-install  Run `npm ci --include=dev` even if the lockfile hash cache matches
  --junit FILE     Write JUnit XML here (default: test-reports/zhihu-bridge-junit.xml)
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --no-install) install=0 ;;
        --force-install) force_install=1 ;;
        --junit)
            if [[ $# -lt 2 ]]; then
                echo "--junit needs a value" >&2
                usage
                exit 2
            fi
            junit_file="$2"
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
    shift
done

if [[ ! -d "$bridge_dir" ]]; then
    echo "zhihu-bridge:check: directory not found: ${bridge_dir}" >&2
    exit 1
fi

if [[ "$junit_file" != /* ]]; then
    junit_file="${repo_root}/${junit_file}"
fi

content_hash="$(node "${repo_root}/scripts/zhihu-bridge-hash.mjs" "$bridge_dir")" || exit 1
src_tag="src-${content_hash:0:12}"
lock_hash="$(node "${repo_root}/scripts/zhihu-bridge-hash.mjs" --lockfile "$bridge_dir")" || exit 1
node_ver="$(node -v)"

echo "==> zhihu-bridge:check (${src_tag}, dir: ${bridge_dir})"

stamp_file="${bridge_dir}/node_modules/.pa-lockfile-hash"
expected_stamp="${lock_hash}:${node_ver}"

if [[ "$install" == '1' ]]; then
    if [[ "$force_install" == '0' \
        && -f "$stamp_file" \
        && "$(cat "$stamp_file" 2>/dev/null || true)" == "$expected_stamp" \
        && -x "${bridge_dir}/node_modules/.bin/vitest" \
        && -x "${bridge_dir}/node_modules/.bin/tsc" ]]; then
        echo "==> zhihu-bridge: dependencies up to date (lockfile ${lock_hash:0:12}, ${node_ver}); skipping npm ci"
    else
        echo "==> zhihu-bridge: npm ci --include=dev (lockfile ${lock_hash:0:12}, ${node_ver})"
        if ! (cd "$bridge_dir" && npm ci --include=dev --no-audit --no-fund); then
            echo "!!! zhihu-bridge: npm ci FAILED" >&2
            exit 1
        fi
        printf '%s\n' "$expected_stamp" > "$stamp_file"
    fi
else
    if [[ ! -x "${bridge_dir}/node_modules/.bin/vitest" || ! -x "${bridge_dir}/node_modules/.bin/tsc" ]]; then
        echo "zhihu-bridge:check: --no-install was passed but node_modules is missing in ${bridge_dir}" >&2
        exit 1
    fi
fi

mkdir -p "$(dirname "$junit_file")"

vitest_args=(
    run
    --reporter=default
    --reporter=junit
    "--outputFile.junit=${junit_file}"
)
if [[ -n "${VITEST_MAX_FORKS:-}" && "${VITEST_MAX_FORKS}" =~ ^[1-9][0-9]*$ ]]; then
    vitest_args+=("--maxWorkers=${VITEST_MAX_FORKS}")
fi

failures=()

echo "==> zhihu-bridge: vitest (JUnit -> ${junit_file})"
if ! (cd "$bridge_dir" && ./node_modules/.bin/vitest "${vitest_args[@]}"); then
    echo "!!! zhihu-bridge: vitest FAILED"
    failures+=('vitest')
fi

echo "==> zhihu-bridge: typecheck"
if ! (cd "$bridge_dir" && npm run typecheck); then
    echo "!!! zhihu-bridge: typecheck FAILED"
    failures+=('typecheck')
fi

if [[ ${#failures[@]} -gt 0 ]]; then
    echo "zhihu-bridge:check FAILED: ${failures[*]}" >&2
    exit 1
fi

echo "==> zhihu-bridge:check passed (${src_tag})."
