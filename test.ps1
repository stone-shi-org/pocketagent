<#
.SYNOPSIS
Windows CI test and build entry point (PA-276). Mirror of test.sh for Windows
build agents.

.DESCRIPTION
Runs install, protocol build, Windows-safe vitest subset (writing JUnit XML
into test-reports/junit.xml), full workspace build, lint, and typecheck.

Usage:
  pwsh -NoProfile -File .\test.ps1              # install, test, build, lint, typecheck
  pwsh -NoProfile -File .\test.ps1 -NoInstall   # skip pnpm install (already warm)
  pwsh -NoProfile -File .\test.ps1 -Full        # run full vitest.config.ts (experimental on Windows)

Required Windows agent toolchain (see docs/windows-ci.md):
  - Git for Windows (2.40+, core.longpaths=true; .gitattributes enforces LF)
  - Node.js 22+ LTS
  - pnpm 12.3.4 (via corepack enable or standalone installer)
  - PowerShell 7+ (pwsh)
  - Python 3.12 (for node-gyp fallback if native prebuilds are unavailable)
  - Visual Studio 2022 Build Tools with "Desktop development with C++" (VCTools
    workload + Windows SDK; node-pty and better-sqlite3 ship Windows prebuilds
    for Node 22, but VCTools is required whenever a source rebuild runs)
  - Recommended Windows Defender exclusions: repo checkout dir, pnpm store
    (%LOCALAPPDATA%\pnpm\store), and agent temp directory

Design invariants (matching test.sh):
  1. Tests run first (right after install and pnpm protocol) so
     test-reports/junit.xml always exists for Bamboo's JUnit parser even when
     build, lint, or typecheck fail.
  2. Nothing aborts early after pnpm protocol: every check runs and failures
     are collected so one CI build reports test, build, lint, and typecheck
     problems together.
  3. --frozen-lockfile is non-negotiable and aborts immediately on failure.
#>
[CmdletBinding()]
param(
    [switch]$NoInstall,
    [switch]$Full,
    [string]$Config = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $RepoRoot

if ([string]::IsNullOrWhiteSpace($Config)) {
    if ($Full) {
        $Config = 'vitest.config.ts'
    } else {
        $Config = 'vitest.windows.config.ts'
    }
}

# Clean and recreate test-reports/ so stale XML from a prior build never masks
# a failure to produce results in the current run.
$ReportsDir = Join-Path $RepoRoot 'test-reports'
if (Test-Path -LiteralPath $ReportsDir) {
    Remove-Item -LiteralPath $ReportsDir -Recurse -Force
}
New-Item -ItemType Directory -Path $ReportsDir -Force | Out-Null
$JunitFile = Join-Path $ReportsDir 'junit.xml'

$Failures = [System.Collections.Generic.List[string]]::new()
$script:LastNativeExitCode = 0

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [string[]]$ArgumentList = @()
    )

    # Check executable availability explicitly so a missing binary never
    # masquerades as exit 0 when $ErrorActionPreference is 'Continue'.
    if (-not (Get-Command $FilePath -ErrorAction SilentlyContinue)) {
        Write-Host "!!! Command not found on PATH: $FilePath"
        $script:LastNativeExitCode = 127
        return
    }

    # Native tools (git, pnpm, vitest, eslint) legitimately write diagnostics to
    # stderr; check $LASTEXITCODE rather than letting stderr become a
    # terminating PowerShell error. Store the exit code in $script:LastNativeExitCode
    # instead of returning it so native stdout streams straight to the CI log
    # without being captured into a PowerShell return value.
    $prevPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = 0
        & $FilePath @ArgumentList
        if ($null -eq $LASTEXITCODE) {
            $script:LastNativeExitCode = 0
        } else {
            $script:LastNativeExitCode = [int]$LASTEXITCODE
        }
    } finally {
        $ErrorActionPreference = $prevPreference
    }
}

function Invoke-Step {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Label,
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [string[]]$ArgumentList = @()
    )

    Write-Host "==> $Label"
    Invoke-Native -FilePath $FilePath -ArgumentList $ArgumentList
    $code = $script:LastNativeExitCode
    if ($code -ne 0) {
        Write-Host "!!! $Label FAILED (exit $code)"
        $Failures.Add($Label)
    }
}

if (-not $NoInstall) {
    # A failed install is worth aborting on: every step below would fail for
    # the same reason and bury the actual error.
    Write-Host '==> pnpm install --frozen-lockfile'
    Invoke-Native -FilePath 'pnpm' -ArgumentList @('install', '--frozen-lockfile')
    if ($script:LastNativeExitCode -ne 0) {
        Write-Host "!!! install FAILED (exit $script:LastNativeExitCode)"
        exit $script:LastNativeExitCode
    }
}

# Prepend node_modules\.bin to PATH so workspace binaries resolve consistently.
$LocalBin = Join-Path (Join-Path $RepoRoot 'node_modules') '.bin'
if (-not (Test-Path -LiteralPath $LocalBin)) {
    New-Item -ItemType Directory -Path $LocalBin -Force | Out-Null
}
$PathSep = [System.IO.Path]::PathSeparator
$env:PATH = "$LocalBin$PathSep$($env:PATH)"

# packages/protocol and packages/node-kit are consumed as compiled output, so
# they must be built before vitest, build, lint, or typecheck.
Write-Host '==> pnpm protocol'
Invoke-Native -FilePath 'pnpm' -ArgumentList @('protocol')
if ($script:LastNativeExitCode -ne 0) {
    Write-Host "!!! protocol build FAILED (exit $script:LastNativeExitCode)"
    exit $script:LastNativeExitCode
}

# Run tests first so JUnit XML is always written even if build/lint/typecheck fail.
Invoke-Step -Label "pnpm test (vitest --config $Config)" -FilePath 'pnpm' -ArgumentList @(
    'exec', 'vitest', 'run',
    '--config', $Config,
    '--poolOptions.forks.maxForks=4',
    '--reporter=default',
    '--reporter=junit',
    "--outputFile.junit=$JunitFile"
)

Invoke-Step -Label 'pnpm build' -FilePath 'pnpm' -ArgumentList @('build')
Invoke-Step -Label 'pnpm lint' -FilePath 'pnpm' -ArgumentList @('lint')
Invoke-Step -Label 'pnpm typecheck' -FilePath 'pnpm' -ArgumentList @('typecheck')

if ($Failures.Count -gt 0) {
    Write-Host ''
    Write-Host ("FAILED: " + ($Failures -join ', '))
    exit 1
}

Write-Host ''
Write-Host 'All Windows checks passed.'
exit 0
