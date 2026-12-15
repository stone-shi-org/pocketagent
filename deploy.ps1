# Deploy PocketAgent on Windows from this checkout: pull, install, build,
# restart (or install) the scheduled task, and verify the served frontend.
#
#   .\deploy.ps1              # pull, install, build, restart/install task, verify
#   .\deploy.ps1 -NoPull      # deploy what is already checked out (--no-pull)
#   .\deploy.ps1 -KeepAwake   # pass -KeepAwake if first-time install runs
#
# Manages the per-user interactive logon scheduled task via
# scripts\windows\pocketagent-task.ps1.
#
# PowerShell compatibility: pure ASCII with LF line endings (.gitattributes
# keeps *.ps1 as LF). Compatible with both Windows PowerShell 5.1
# (powershell.exe) and PowerShell 7+ (pwsh.exe).

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$TaskScript = Join-Path (Join-Path (Join-Path $RepoRoot 'scripts') 'windows') 'pocketagent-task.ps1'
$TaskName = if ($env:PA_TASK_NAME) { $env:PA_TASK_NAME } else { 'PocketAgent' }

function Write-Die {
  param([string]$Message)
  [Console]::Error.WriteLine("error: $Message")
  exit 1
}

function Show-Usage {
  Write-Output 'Usage:'
  Write-Output '  .\deploy.ps1 [-NoPull | --no-pull] [-KeepAwake | --keep-awake]'
  Write-Output ''
  Write-Output 'Pulls, installs dependencies, builds, restarts (or installs) the'
  Write-Output 'PocketAgent Windows scheduled task, and verifies /health and asset hashes.'
}

function Test-IsWindows {
  if ($PSVersionTable.PSVersion.Major -lt 6) { return $true }
  if ($env:OS -eq 'Windows_NT') { return $true }
  return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Get-EnvValue {
  param([string]$Key)
  $file = if ($env:PA_ENV_FILE) { $env:PA_ENV_FILE } else { Join-Path $RepoRoot '.env' }
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return '' }
  $pattern = '^\s*' + [regex]::Escape($Key) + '\s*=(.*)$'
  $value = ''
  foreach ($rawLine in [System.IO.File]::ReadAllLines($file)) {
    $line = $rawLine.TrimEnd("`r")
    if ($line -match $pattern) {
      $v = $Matches[1].Trim()
      if (($v.Length -ge 2) -and (
        ($v.StartsWith('"') -and $v.EndsWith('"')) -or
        ($v.StartsWith("'") -and $v.EndsWith("'"))
      )) {
        $v = $v.Substring(1, $v.Length - 2)
      }
      $value = $v
    }
  }
  return $value
}

function Resolve-BaseUrl {
  $hostVal = Get-EnvValue 'HOST'
  if ([string]::IsNullOrWhiteSpace($hostVal)) { $hostVal = '127.0.0.1' }
  $portVal = Get-EnvValue 'PORT'
  if ([string]::IsNullOrWhiteSpace($portVal)) { $portVal = '8787' }
  if ($hostVal -eq '0.0.0.0' -or $hostVal -eq '::') { $hostVal = '127.0.0.1' }
  if ($hostVal -like '*:*' -and -not ($hostVal.StartsWith('[') -and $hostVal.EndsWith(']'))) {
    $hostVal = "[$hostVal]"
  }
  return "http://${hostVal}:${portVal}"
}

function Invoke-NativeStep {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @()
  )
  if (-not (Get-Command $FilePath -ErrorAction SilentlyContinue)) {
    Write-Die "command not found on PATH: $FilePath"
  }
  $prevPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $global:LASTEXITCODE = 0
    & $FilePath @ArgumentList
    $code = if ($null -eq $LASTEXITCODE) { 0 } else { [int]$LASTEXITCODE }
  } finally {
    $ErrorActionPreference = $prevPreference
  }
  if ($code -ne 0) {
    Write-Die "$FilePath $($ArgumentList -join ' ') failed with exit code $code."
  }
}

function Get-CurrentPowerShellExe {
  if ($PSVersionTable.PSVersion.Major -ge 6) {
    $pwsh = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
    if ($pwsh -and $pwsh.Source) { return $pwsh.Source }
    $pwshUnix = Get-Command 'pwsh' -ErrorAction SilentlyContinue
    if ($pwshUnix -and $pwshUnix.Source) { return $pwshUnix.Source }
  }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  return Join-Path (Join-Path (Join-Path (Join-Path $sysRoot 'System32') 'WindowsPowerShell') 'v1.0') 'powershell.exe'
}

function Invoke-TaskScript {
  param([string[]]$TaskArgs)
  $psExe = Get-CurrentPowerShellExe
  $fullArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $TaskScript) + $TaskArgs
  Invoke-NativeStep -FilePath $psExe -ArgumentList $fullArgs
}

function Main {
  param([string[]]$CliArgs)
  $pull = $true
  $keepAwake = $false

  foreach ($a in $CliArgs) {
    switch -Regex ($a) {
      '^(?i)(--no-pull|-NoPull)$' { $pull = $false }
      '^(?i)(--keep-awake|-KeepAwake)$' { $keepAwake = $true }
      '^(?i)(-h|--help|-Help)$' { Show-Usage; exit 0 }
      default {
        [Console]::Error.WriteLine("unknown option: $a")
        exit 2
      }
    }
  }

  if (-not (Test-IsWindows)) {
    Write-Die 'this script is for Windows. On Linux and macOS use ./deploy.sh.'
  }

  Set-Location -LiteralPath $RepoRoot

  if ($pull) {
    Write-Output '==> git pull'
    Invoke-NativeStep -FilePath 'git' -ArgumentList @('pull', '--ff-only')
  }

  Write-Output '==> pnpm install'
  Invoke-NativeStep -FilePath 'pnpm' -ArgumentList @('install')

  Write-Output '==> pnpm build'
  Invoke-NativeStep -FilePath 'pnpm' -ArgumentList @('build')

  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Output "==> restart $TaskName"
    Invoke-TaskScript -TaskArgs @('restart')
  } else {
    Write-Output "==> install $TaskName"
    $installArgs = @('install')
    if ($keepAwake) { $installArgs += '-KeepAwake' }
    Invoke-TaskScript -TaskArgs $installArgs
  }

  $baseUrl = Resolve-BaseUrl
  $webDist = Get-EnvValue 'POCKETAGENT_WEB_DIST'
  if ([string]::IsNullOrWhiteSpace($webDist)) { $webDist = Join-Path 'apps' (Join-Path 'web' 'dist') }
  $webDistAbs = if ([System.IO.Path]::IsPathRooted($webDist)) { $webDist } else { Join-Path $RepoRoot $webDist }

  Write-Output "==> waiting for the service to come back up ($baseUrl)"
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $null = Invoke-WebRequest -Uri "$baseUrl/health" -UseBasicParsing -TimeoutSec 2
      $ready = $true
      break
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  if (-not $ready) {
    [Console]::Error.WriteLine("FAILED: $baseUrl/health did not answer within 30s.")
    [Console]::Error.WriteLine('Check logs with: .\scripts\windows\pocketagent-task.ps1 logs')
    exit 1
  }

  Write-Output '==> verifying served index.html matches the assets on disk'
  $indexHtmlPath = Join-Path $webDistAbs 'index.html'
  $expectedJs = ''
  if (Test-Path -LiteralPath $indexHtmlPath -PathType Leaf) {
    $indexContent = [System.IO.File]::ReadAllText($indexHtmlPath)
    if ($indexContent -match '/assets/index-[^"]+\.js') {
      $expectedJs = $Matches[0]
    }
  }

  $servedJs = ''
  try {
    $homeResp = Invoke-WebRequest -Uri "$baseUrl/" -UseBasicParsing -TimeoutSec 3
    $bodyText = if ($homeResp.Content -is [byte[]]) {
      [System.Text.Encoding]::UTF8.GetString($homeResp.Content)
    } else {
      [string]$homeResp.Content
    }
    if ($bodyText -match '/assets/index-[^"]+\.js') {
      $servedJs = $Matches[0]
    }
  } catch {
    $servedJs = ''
  }

  if ([string]::IsNullOrWhiteSpace($servedJs)) {
    [Console]::Error.WriteLine("FAILED: could not fetch index.html from $baseUrl/")
    [Console]::Error.WriteLine('Check logs with: .\scripts\windows\pocketagent-task.ps1 logs')
    exit 1
  }

  $assetRel = $servedJs.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
  $assetFile = Join-Path $webDistAbs $assetRel
  if (-not (Test-Path -LiteralPath $assetFile -PathType Leaf)) {
    [Console]::Error.WriteLine("FAILED: server is serving $servedJs but $assetFile does not exist on disk.")
    [Console]::Error.WriteLine('The restart did not pick up the new build. Check ".\scripts\windows\pocketagent-task.ps1 status" or "logs" and retry.')
    exit 1
  }

  if (-not [string]::IsNullOrWhiteSpace($expectedJs) -and ($servedJs -ne $expectedJs)) {
    [Console]::Error.WriteLine("FAILED: server is serving $servedJs but $indexHtmlPath expects $expectedJs.")
    [Console]::Error.WriteLine('The restart did not pick up the new build. Check ".\scripts\windows\pocketagent-task.ps1 status" or "logs" and retry.')
    exit 1
  }

  Write-Output "==> OK: deployed and serving $servedJs"
  Invoke-TaskScript -TaskArgs @('status')
}

if ($env:PA_DEPLOY_SOURCE_ONLY -ne '1') {
  Main -CliArgs $args
}
