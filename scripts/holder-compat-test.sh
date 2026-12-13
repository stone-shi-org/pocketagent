#!/usr/bin/env bash
# Run PocketAgent's session-holder reattach tests against the oldest supported
# holder wire protocol version (PA-292: current and two previous versions -> v1).
#
#   pnpm holder:compat
#   REQUIRE_HOLDER_COMPAT=1 pnpm holder:compat          # fail instead of skipping when no binary exists
#   POCKETAGENT_OLDEST_HOLDER_BIN=/path/to/pa-holder-v1 pnpm holder:compat
#
# When `POCKETAGENT_OLDEST_HOLDER_BIN` is provided, tests run directly against
# that pinned older binary. Otherwise, if a built `pa-holder` binary exists, a
# temporary wrapper runs it with `--compat-protocol-max 1` so it advertises and
# enforces strict protocol v1 semantics (`protocol: { min: 1, max: 1 }`, rejecting
# v2 `upgrade` / `shutdown` operations).
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

detect_platform_tag() {
    local os arch
    os="$(uname -s | tr '[:upper:]' '[:lower:]')"
    arch="$(uname -m)"
    case "${os}:${arch}" in
        linux:x86_64 | linux:amd64) echo "linux-x86_64" ;;
        linux:aarch64 | linux:arm64) echo "linux-aarch64" ;;
        darwin:arm64) echo "darwin-arm64" ;;
        darwin:x86_64) echo "darwin-x86_64" ;;
        *) echo "" ;;
    esac
}

resolve_base_holder_bin() {
    local tag
    tag="$(detect_platform_tag)"
    local candidates=()
    if [[ -n "${POCKETAGENT_HOLDER_BIN:-}" ]]; then
        candidates+=("$POCKETAGENT_HOLDER_BIN")
    fi
    if [[ -n "$tag" ]]; then
        candidates+=("${repo_root}/holder-artifacts/pa-holder-${tag}")
    fi
    candidates+=("${repo_root}/holder/target/release/pa-holder")
    candidates+=("${HOME}/.local/bin/pa-holder")

    for c in "${candidates[@]}"; do
        if [[ -x "$c" && -f "$c" ]]; then
            echo "$c"
            return 0
        fi
    done
    return 1
}

tmp_dir=""
cleanup() {
    if [[ -n "$tmp_dir" && -d "$tmp_dir" ]]; then
        rm -rf "$tmp_dir"
    fi
}
trap cleanup EXIT

compat_bin=""
if [[ -n "${POCKETAGENT_OLDEST_HOLDER_BIN:-}" && -x "${POCKETAGENT_OLDEST_HOLDER_BIN}" ]]; then
    compat_bin="${POCKETAGENT_OLDEST_HOLDER_BIN}"
    echo "==> holder:compat: using pinned oldest holder binary ${compat_bin}"
else
    base_bin="$(resolve_base_holder_bin || true)"
    if [[ -z "$base_bin" ]]; then
        if [[ "${REQUIRE_HOLDER_COMPAT:-0}" == '1' ]]; then
            echo 'holder:compat: no pa-holder binary found and REQUIRE_HOLDER_COMPAT=1' >&2
            exit 1
        fi
        echo 'holder:compat: no pa-holder binary found, skipping (run scripts/build-holder.sh first)'
        exit 0
    fi
    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/pa-holder-compat-XXXXXX")"
    compat_bin="${tmp_dir}/pa-holder-v1-compat"
    cat >"$compat_bin" <<EOF
#!/usr/bin/env bash
exec "${base_bin}" --compat-protocol-max 1 "\$@"
EOF
    chmod 0755 "$compat_bin"
    echo "==> holder:compat: testing reattach against oldest supported protocol (v1) via ${base_bin}"
fi

# Ensure node_modules/.bin is on PATH and fixtures are available when invoked standalone.
if [[ -d "${repo_root}/node_modules/.bin" ]]; then
    export PATH="${repo_root}/node_modules/.bin:$PATH"
fi

POCKETAGENT_HOLDER_BIN="$compat_bin" \
    pnpm exec vitest run \
    apps/server/tests/session-holder-claude.test.ts \
    apps/server/tests/session-holder-engines.test.ts
