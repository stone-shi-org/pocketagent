#!/usr/bin/env bash
# Compile-and-unit-test check for the Windows desktop helper (PA-278), runnable on Linux.
#
#   pnpm helper:windows:check
#   REQUIRE_DOTNET=1 pnpm helper:windows:check   # fail instead of skipping when dotnet is absent
#
# The helper is a net8.0-windows WinForms/WPF exe, but the .NET SDK cross-targets Windows from
# Linux (EnableWindowsTargeting), so a Linux box catches compile errors in the Windows-only code
# too. The unit tests target plain net8.0 and compile only the pure sources, so they run here as
# well. What this cannot cover is the real desktop (SendInput, clipboard, UI Automation); that is
# the Windows E2E's job. Producing the shipped exe stays build.ps1's (self-contained publish).
#
# Skips with exit 0 when dotnet is not installed, so test.sh keeps working on a box without it.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
helper_dir="${repo_root}/helpers/windows-desktop"

for d in "$HOME/.dotnet" "$HOME/.local/bin"; do
    if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then export PATH="$d:$PATH"; fi
done

if ! command -v dotnet >/dev/null 2>&1; then
    if [[ "${REQUIRE_DOTNET:-0}" == '1' ]]; then
        echo 'helper:windows:check: dotnet not found and REQUIRE_DOTNET=1' >&2
        exit 1
    fi
    echo 'helper:windows:check: dotnet not found, skipping (install the .NET 8 SDK to enable)'
    exit 0
fi

export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1

status=0
echo "==> dotnet $(dotnet --version): build helper (net8.0-windows, cross-targeted)"
dotnet build "${helper_dir}/src/PocketAgent.DesktopHelper.csproj" -c Release -nologo -v quiet || status=1

echo '==> dotnet test helper unit tests (net8.0)'
dotnet test "${helper_dir}/tests/PocketAgent.DesktopHelper.Tests.csproj" -c Release -nologo -v quiet || status=1

exit "$status"
