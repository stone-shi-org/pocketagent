#!/usr/bin/env bash
# CI test entry point (PA-65). Bamboo's Script task is `./test.sh` then
# `./build.sh`, matching every other plan on that server.
#
#   ./test.sh              # install, test, lint, typecheck
#   ./test.sh --no-install # skip the install step (already warm)
#
# ## Three things here are deliberate and easy to "tidy" into breakage
#
# **Tests run first.** Bamboo's JUnit parser task globs
# `**/test-reports/*.xml`, and a script that dies before vitest ever runs
# leaves no XML — so the build reports "no test results found" instead of
# naming the failing test. Lint and typecheck produce no XML at all, so if they
# ran first, any lint error would present as a mystery.
#
# **Nothing aborts early.** Each step's exit status is collected and the script
# fails at the end, so one run tells you about a test failure *and* a lint
# error rather than making you fix them one build at a time. This is why
# `set -e` is deliberately not in force around the steps themselves.
#
# **`--frozen-lockfile` is not negotiable.** It is what makes a rebuild of a
# tag install the same dependency tree as the original build (the "reproducible"
# acceptance criterion). A warm pnpm store on the one shared build agent can
# mask a lockfile that is actually incomplete — that is exactly how PA-64 found
# the lockfile was missing pnpm 12's own package-manager document.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_root"

# Ensure standard binary locations are on PATH in case the CI runner has a minimal PATH.
for bin_dir in /usr/local/bin /usr/bin "$HOME/.local/share/pnpm" "$HOME/.cargo/bin"; do
    if [[ -d "$bin_dir" && ":$PATH:" != *":$bin_dir:"* ]]; then
        export PATH="$bin_dir:$PATH"
    fi
done

install=1
[[ "${1:-}" == '--no-install' ]] && install=0

reports_dir="${repo_root}/test-reports"
rm -rf "$reports_dir"
mkdir -p "$reports_dir"

failures=()
run() {
    local label="$1"
    shift
    echo "==> ${label}"
    if ! "$@"; then
        echo "!!! ${label} FAILED"
        failures+=("$label")
    fi
}

if [[ "$install" == '1' ]]; then
    # A failed install is the one thing worth aborting on: every step below
    # would fail for the same reason and the output would bury the cause.
    echo '==> pnpm install --frozen-lockfile'
    if ! pnpm install --frozen-lockfile; then
        echo '!!! install FAILED'
        exit 1
    fi
fi

# Ensure node_modules/.bin is on PATH
mkdir -p "${repo_root}/node_modules/.bin"
export PATH="${repo_root}/node_modules/.bin:$PATH"

# Ensure Claude Code CLI is available for tests that exercise default agent sessions.
# @anthropic-ai/claude-agent-sdk includes a platform-specific native binary in node_modules;
# link it to node_modules/.bin/claude if not already present.
if [[ ! -x "${repo_root}/node_modules/.bin/claude" ]]; then
    sdk_claude="$(find "${repo_root}/node_modules" -path "*/@anthropic-ai/claude-agent-sdk-*/claude" -type f 2>/dev/null | head -n 1)"
    if [[ -n "$sdk_claude" && -f "$sdk_claude" ]]; then
        chmod +x "$sdk_claude"
        ln -sf "$sdk_claude" "${repo_root}/node_modules/.bin/claude"
        echo "==> Linked bundled Claude binary to node_modules/.bin/claude"
    fi
fi

# Ensure agent fixtures are linked into node_modules/.bin for tests if executables are not on PATH
for agent_pair in "codex:fake-codex-app-server.mjs" "agy:fake-agy.mjs" "opencode:fake-opencode-server.mjs" "pi:fake-pi-rpc.mjs"; do
    bin_name="${agent_pair%%:*}"
    fixture_name="${agent_pair##*:}"
    if ! command -v "$bin_name" >/dev/null 2>&1; then
        ln -sf "${repo_root}/apps/server/tests/fixtures/${fixture_name}" "${repo_root}/node_modules/.bin/${bin_name}"
    fi
done

# `packages/protocol` is consumed as compiled output, so it must exist before
# anything typechecks, lints or tests against it. Same reason the root
# package.json scripts each start with `pnpm protocol`.
echo '==> pnpm protocol'
if ! pnpm protocol; then
    echo '!!! protocol build FAILED'
    exit 1
fi

# The junit reporter writes its XML even when tests fail, which is the whole
# point of running this first. `default` is kept alongside it so a human
# reading the build log still sees the normal progress output.
# Fork concurrency defaults to `min(cpus, 6)` in `vitest.config.ts` and can be
# overridden via `VITEST_MAX_FORKS`.
run 'pnpm test (vitest)' pnpm exec vitest run \
    --reporter=default \
    --reporter=junit \
    --outputFile.junit="${reports_dir}/junit.xml"

# Windows desktop helper (C#): compile + unit tests. Skips itself when no .NET SDK is
# installed, so this stays green on a runner without one.
run 'helper:windows:check (dotnet)' bash scripts/helper-windows-check.sh

# Session holder daemon (Rust, PA-289): unit tests. Skips itself when cargo is absent.
run 'holder:check (cargo)' bash scripts/holder-check.sh

# Session holder oldest-supported protocol compatibility (PA-292): runs reattach tests
# against protocol v1 when a pa-holder binary is available.
run 'holder:compat (oldest supported protocol)' bash scripts/holder-compat-test.sh

# Standalone Zhihu Bridge sidecar (PA-343 / PA-344): frozen-lockfile install (cached by
# lockfile hash), unit tests (emitting test-reports/zhihu-bridge-junit.xml), and typecheck.
if [[ "$install" == '1' ]]; then
    run 'zhihu-bridge:check (vitest + typecheck)' bash scripts/zhihu-bridge-check.sh
else
    run 'zhihu-bridge:check (vitest + typecheck)' bash scripts/zhihu-bridge-check.sh --no-install
fi

# `pnpm protocol` already succeeded above, so run eslint and workspace
# typechecks directly in parallel without rebuilding protocol twice more.
echo '==> eslint + typecheck (parallel)'
lint_log="$(mktemp)"
typecheck_log="$(mktemp)"
trap 'rm -f "$lint_log" "$typecheck_log"' EXIT

pnpm exec eslint . >"$lint_log" 2>&1 &
lint_pid=$!
pnpm -r typecheck >"$typecheck_log" 2>&1 &
typecheck_pid=$!

lint_rc=0
wait "$lint_pid" || lint_rc=$?
typecheck_rc=0
wait "$typecheck_pid" || typecheck_rc=$?

echo '==> pnpm lint (eslint)'
cat "$lint_log"
if [[ "$lint_rc" -ne 0 ]]; then
    echo '!!! pnpm lint FAILED'
    failures+=('pnpm lint')
fi

echo '==> pnpm typecheck'
cat "$typecheck_log"
if [[ "$typecheck_rc" -ne 0 ]]; then
    echo '!!! pnpm typecheck FAILED'
    failures+=('pnpm typecheck')
fi

if [[ ${#failures[@]} -gt 0 ]]; then
    echo
    echo "FAILED: ${failures[*]}"
    exit 1
fi

echo
echo 'All checks passed.'
