#Requires -Version 5.1
<#
.SYNOPSIS
    Build the self-contained single-file Windows desktop helper (PA-278).

.DESCRIPTION
    Publishes helpers/windows-desktop/src/PocketAgent.DesktopHelper.csproj as a
    self-contained win-x64 single-file executable at:
      helpers/windows-desktop/dist/pocketagent-desktop-helper.exe

    Requires the .NET 8 SDK on Windows (or cross-targeting host).
    Do NOT commit the compiled binary.
#>
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',

    [ValidateSet('win-x64', 'win-arm64')]
    [string]$Runtime = 'win-x64',

    [switch]$SkipTests
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$HelperRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectPath = Join-Path $HelperRoot 'src\PocketAgent.DesktopHelper.csproj'
$SolutionPath = Join-Path $HelperRoot 'PocketAgent.DesktopHelper.sln'
$DistDir = Join-Path $HelperRoot 'dist'
$OutputExe = Join-Path $DistDir 'pocketagent-desktop-helper.exe'

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnet) {
    Write-Error 'dotnet SDK 8.0+ is required to build the Windows desktop helper. Install from https://dotnet.microsoft.com/download/dotnet/8.0'
    exit 1
}

Write-Host "Using dotnet: $(& $dotnet.Source --version)"

if (-not $SkipTests) {
    Write-Host 'Running C# unit tests...'
    & $dotnet.Source test $SolutionPath -c $Configuration --nologo
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
}

if (Test-Path $DistDir) {
    Remove-Item -Recurse -Force $DistDir
}
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null

Write-Host "Publishing self-contained single-file helper ($Runtime, $Configuration)..."
& $dotnet.Source publish $ProjectPath `
    -c $Configuration `
    -r $Runtime `
    --self-contained true `
    -p:PublishSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true `
    -p:DebugType=none `
    -p:DebugSymbols=false `
    -o $DistDir `
    --nologo

if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

if (-not (Test-Path $OutputExe)) {
    Write-Error "Expected published executable not found at $OutputExe"
    exit 1
}

$sizeMb = [Math]::Round((Get-Item $OutputExe).Length / 1MB, 2)
Write-Host "Built $OutputExe ($sizeMb MB)"
