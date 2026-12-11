# Install PocketAgent on Windows as a per-user interactive logon scheduled task
# with a supervisor loop (PA-273).
#
#   scripts\windows\pocketagent-task.ps1 install [-KeepAwake] [-WithToConsole]
#   scripts\windows\pocketagent-task.ps1 uninstall
#   scripts\windows\pocketagent-task.ps1 restart | status | logs
#   scripts\windows\pocketagent-task.ps1 render [-KeepAwake] [-ToConsole]
#   scripts\windows\pocketagent-task.ps1 install-to-console | uninstall-to-console | to-console
#
# GNU-style aliases (--keep-awake, --with-to-console, --to-console) are also
# accepted to match scripts/macos/pocketagent-launchagent.sh.
#
# Why a per-user interactive logon task and NOT a Windows service:
#
# - A Windows service runs in session 0, which has no interactive desktop
#   (measured in docs/windows-phase0-findings.md: fake 1024x768 screen, no
#   input desktop, screen capture fails with "handle is invalid"). Service
#   accounts also lack your %USERPROFILE% agent logins (~/.claude, ~/.codex).
# - A logon task (AtLogOn, LogonType InteractiveToken, RunLevel LeastPrivilege)
#   runs as you, inside your logged-in desktop session (session 1), with your
#   %USERPROFILE% and normal non-elevated desktop privileges.
#
# Why a supervisor loop:
#
# - PocketAgent restarts itself over POST /api/admin/restart by draining and
#   exiting 75 (PA-69). Windows Task Scheduler's "restart on failure" only
#   retries a task that fails to START; a task whose process exits 75 is never
#   restarted by Task Scheduler.
# - The `supervise` loop restarts node after 5 s on exit 75 or any non-zero
#   crash, and stays stopped on exit 0. The child node.exe runs inside a
#   Windows Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE), and `restart` /
#   `uninstall` also tree-kill recorded PIDs via `taskkill /T /F /PID`, so
#   stopping the task never leaves an orphaned node.exe behind.
# - The task launches through `conhost.exe --headless`: on Windows 11,
#   `-WindowStyle Hidden` alone still leaves a Windows Terminal entry on the
#   taskbar.
#
# Auto-logon caveat: Windows auto-logon applies only at boot. If you explicitly
# sign out, Windows waits at the sign-in screen and the logon task does not run
# until someone signs back in.
#
# PowerShell compatibility: pure ASCII with LF line endings (.gitattributes
# keeps *.ps1 as LF). Compatible with both Windows PowerShell 5.1
# (powershell.exe) and PowerShell 7+ (pwsh.exe). The task prefers pwsh.exe when
# installed and falls back to Windows PowerShell 5.1.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptPath = $MyInvocation.MyCommand.Path
$ScriptDir = Split-Path -Parent $ScriptPath
$Repo = if ($env:PA_REPO) { $env:PA_REPO } else { Split-Path -Parent (Split-Path -Parent $ScriptDir) }
$TaskName = if ($env:PA_TASK_NAME) { $env:PA_TASK_NAME } else { 'PocketAgent' }
$ToConsoleTaskName = if ($env:PA_TO_CONSOLE_TASK_NAME) { $env:PA_TO_CONSOLE_TASK_NAME } else { 'PocketAgentToConsole' }

if ($env:PA_LOG_DIR) {
  $LogDir = $env:PA_LOG_DIR
} elseif ($env:LOCALAPPDATA) {
  $LogDir = Join-Path $env:LOCALAPPDATA 'PocketAgent'
} elseif ($env:USERPROFILE) {
  $LogDir = Join-Path (Join-Path (Join-Path $env:USERPROFILE 'AppData') 'Local') 'PocketAgent'
} else {
  $LogDir = Join-Path $Repo 'data'
}

$LogFile = Join-Path $LogDir 'server.log'
$SupervisorPidFile = Join-Path $LogDir 'supervisor.pid'
$ServerPidFile = Join-Path $LogDir 'server.pid'
$RestartDelaySec = if ($env:PA_RESTART_DELAY_SEC -and ($env:PA_RESTART_DELAY_SEC -match '^\d+$')) { [int]$env:PA_RESTART_DELAY_SEC } else { 5 }
$LogMaxBytes = if ($env:PA_LOG_MAX_BYTES -and ($env:PA_LOG_MAX_BYTES -match '^\d+$')) { [int64]$env:PA_LOG_MAX_BYTES } else { 10485760 }

function Write-Die {
  param([string]$Message)
  [Console]::Error.WriteLine("error: $Message")
  exit 1
}

function Write-Warn {
  param([string]$Message)
  [Console]::Error.WriteLine("warning: $Message")
}

function Write-Info {
  param([string]$Message)
  Write-Output $Message
}

function Escape-Xml {
  param([string]$Value)
  if ([string]::IsNullOrEmpty($Value)) { return '' }
  return [System.Security.SecurityElement]::Escape($Value)
}

function Test-IsWindows {
  if ($PSVersionTable.PSVersion.Major -lt 6) { return $true }
  if ($env:OS -eq 'Windows_NT') { return $true }
  return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Assert-Windows {
  if (-not (Test-IsWindows)) {
    Write-Die 'this script is for Windows. On macOS use scripts/macos/pocketagent-launchagent.sh; on Linux use the systemd unit in the README.'
  }
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-InteractiveSession {
  try {
    $sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    return ($sid -gt 0 -and [Environment]::UserInteractive)
  } catch {
    return $false
  }
}

function Get-TargetUserId {
  if ($env:PA_USER) { return $env:PA_USER }
  if ($env:USERDOMAIN -and $env:USERNAME) {
    return "$($env:USERDOMAIN)\$($env:USERNAME)"
  }
  if ($env:USERNAME) { return $env:USERNAME }
  try {
    return [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  } catch {
    return 'CURRENTUSER'
  }
}

function Get-ShortUsername {
  param([string]$UserId)
  $short = $UserId
  $slash = $UserId.LastIndexOf('\')
  if ($slash -ge 0) {
    $short = $UserId.Substring($slash + 1)
  }
  if ($short -notmatch '^[A-Za-z0-9._-]+$') {
    Write-Die "refusing to render task for unexpected username format: $UserId"
  }
  return $short
}

function Get-EnvValue {
  param([string]$Key)
  $file = Join-Path $Repo '.env'
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return '' }
  $pattern = '^\s*' + [regex]::Escape($Key) + '=(.*)$'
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

function Find-Node {
  if ($env:PA_NODE) { return $env:PA_NODE }
  foreach ($candidate in @('node.exe', 'node')) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
  }
  $fallbacks = @()
  if ($env:ProgramFiles) {
    $fallbacks += (Join-Path (Join-Path $env:ProgramFiles 'nodejs') 'node.exe')
  }
  if (${env:ProgramFiles(x86)}) {
    $fallbacks += (Join-Path (Join-Path ${env:ProgramFiles(x86)} 'nodejs') 'node.exe')
  }
  foreach ($p in $fallbacks) {
    if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
  }
  return ''
}

function Find-PowerShell {
  if ($env:PA_PWSH) { return $env:PA_PWSH }
  $cmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  if ($env:ProgramFiles) {
    $pwsh7 = Join-Path (Join-Path (Join-Path $env:ProgramFiles 'PowerShell') '7') 'pwsh.exe'
    if (Test-Path -LiteralPath $pwsh7 -PathType Leaf) { return $pwsh7 }
  }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  return Join-Path (Join-Path (Join-Path (Join-Path $sysRoot 'System32') 'WindowsPowerShell') 'v1.0') 'powershell.exe'
}

function Find-Conhost {
  if ($env:PA_CONHOST) { return $env:PA_CONHOST }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  return Join-Path (Join-Path $sysRoot 'System32') 'conhost.exe'
}

function Render-MainTaskXml {
  param(
    [bool]$KeepAwake = $false
  )
  $node = Find-Node
  if ([string]::IsNullOrEmpty($node)) {
    Write-Die 'node not found on PATH. Install Node 22+ or set PA_NODE.'
  }
  $pwsh = Find-PowerShell
  $conhost = Find-Conhost
  $userId = Get-TargetUserId

  # conhost.exe --headless launches PowerShell without opening a Windows
  # Terminal window or taskbar button on Windows 11.
  $taskScript = Join-Path (Join-Path (Join-Path $Repo 'scripts') 'windows') 'pocketagent-task.ps1'
  $supArgs = "--headless `"$pwsh`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$taskScript`" supervise -NodePath `"$node`""
  if ($KeepAwake) {
    $supArgs = "$supArgs -KeepAwake"
  }

  $eUser = Escape-Xml $userId
  $eConhost = Escape-Xml $conhost
  $eArgs = Escape-Xml $supArgs
  $eRepo = Escape-Xml $Repo

  return @"
<?xml version="1.0" encoding="UTF-16"?>
<!-- Generated by scripts/windows/pocketagent-task.ps1. Re-run "install" after
     moving the checkout or changing Node; edit .env for server settings. -->
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>PocketAgent per-user interactive logon supervisor (PA-273)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$eUser</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$eUser</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <DisallowStartOnRemoteAppSession>false</DisallowStartOnRemoteAppSession>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$eConhost</Command>
      <Arguments>$eArgs</Arguments>
      <WorkingDirectory>$eRepo</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

function Render-ToConsoleTaskXml {
  $userId = Get-TargetUserId
  $shortUser = Get-ShortUsername $userId
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  $winPs = Join-Path (Join-Path (Join-Path (Join-Path $sysRoot 'System32') 'WindowsPowerShell') 'v1.0') 'powershell.exe'

  # Runs as NT AUTHORITY\SYSTEM (S-1-5-18) so tscon can move the target user's
  # disconnected RDP session back to the physical console without a password.
  # Target username is fixed at install time; callers cannot pass arguments.
  $inlineCmd = "`$u='$shortUser'; `$p=`$u.Substring(0,[Math]::Min(20,`$u.Length)); `$rx='^\s*>?'+[regex]::Escape(`$p)+'\s+(?:(?<name>[^\d\s]\S*)\s+)?(?<id>\d+)\s+(?<state>\S+)'; `$q=Join-Path `$env:SystemRoot 'System32\query.exe'; `$t=Join-Path `$env:SystemRoot 'System32\tscon.exe'; `$hit=`$null; foreach(`$l in (& `$q user 2>`$null)){ if(`$l -match `$rx){ `$hit=`$Matches; break } }; if(-not `$hit){ exit 2 }; if(`$hit.name -ieq 'console' -and `$hit.state -ieq 'Active'){ exit 0 }; & `$t `$hit.id /dest:console; exit `$LASTEXITCODE"
  $cmdArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"$inlineCmd`""

  $eWinPs = Escape-Xml $winPs
  $eArgs = Escape-Xml $cmdArgs
  $eDesc = Escape-Xml "PocketAgent return-to-console helper for $userId (PA-273)"

  return @"
<?xml version="1.0" encoding="UTF-16"?>
<!-- Generated by scripts/windows/pocketagent-task.ps1. Runs as SYSTEM to
     reattach a disconnected RDP session back to the physical console. -->
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>$eDesc</Description>
  </RegistrationInfo>
  <Triggers />
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <DisallowStartOnRemoteAppSession>false</DisallowStartOnRemoteAppSession>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$eWinPs</Command>
      <Arguments>$eArgs</Arguments>
    </Exec>
  </Actions>
</Task>
"@
}

function Invoke-Preflight {
  if (-not (Test-InteractiveSession)) {
    $sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    Write-Warn "not running in an interactive desktop session (SessionId=$sid, UserInteractive=$([Environment]::UserInteractive)). The logon task will still be registered and will start in your desktop session at next logon."
  }

  $serverEntry = Join-Path (Join-Path (Join-Path (Join-Path $Repo 'apps') 'server') 'dist') 'server.js'
  if (-not (Test-Path -LiteralPath $serverEntry -PathType Leaf)) {
    Write-Die "$serverEntry not found. Run: pnpm install; pnpm build"
  }

  $envFile = Join-Path $Repo '.env'
  if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) {
    Write-Die "$envFile not found. Run: pnpm generate-token (then set POCKETAGENT_WORKSPACE_ROOTS)"
  }

  $token = Get-EnvValue 'POCKETAGENT_AUTH_TOKEN'
  if ([string]::IsNullOrWhiteSpace($token)) {
    Write-Die "POCKETAGENT_AUTH_TOKEN is not set in $envFile. Run: pnpm generate-token"
  }

  $node = Find-Node
  if ([string]::IsNullOrEmpty($node)) {
    Write-Die 'node not found on PATH. Install Node 22+ or set PA_NODE.'
  }
  $majorRaw = ''
  try {
    $majorRaw = (& $node -p 'process.versions.node.split(".")[0]' 2>$null | Select-Object -First 1)
  } catch {
    $majorRaw = '0'
  }
  $major = 0
  if (-not [int]::TryParse([string]$majorRaw, [ref]$major) -or $major -lt 22) {
    Write-Die "$node is Node $majorRaw; PocketAgent needs Node 22 or later."
  }
  if ($node -match '(?i)\\(\.nvm|nvm|nvm4w|\.fnm|fnm|\.volta|volta)\\') {
    Write-Warn "node resolves to a version-manager path ($node). Switching versions will break the task; re-run install afterwards."
  }

  $conhost = Find-Conhost
  if (-not (Test-Path -LiteralPath $conhost -PathType Leaf)) {
    Write-Die "conhost.exe not found at $conhost."
  }

  $hostVal = Get-EnvValue 'HOST'
  if ([string]::IsNullOrWhiteSpace($hostVal)) { $hostVal = '127.0.0.1' }
  if ($hostVal -in @('127.0.0.1', 'localhost', '::1')) {
    Write-Warn 'HOST is loopback, so a Hub on another machine cannot reach this Windows PC. Set HOST to this PC''s Tailscale or LAN address in .env (see README "Adding a Windows PC to a Hub").'
  }
}

function Stop-RecordedPid {
  param(
    [string]$PidFile,
    [string[]]$ExpectedNames
  )
  if (-not (Test-Path -LiteralPath $PidFile -PathType Leaf)) { return }
  $raw = ''
  try {
    $raw = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  } catch {
    $raw = ''
  }
  $targetPid = 0
  if ([int]::TryParse([string]$raw, [ref]$targetPid) -and $targetPid -gt 0 -and $targetPid -ne $PID) {
    $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if ($proc) {
      $nameMatch = $false
      foreach ($n in $ExpectedNames) {
        if ($proc.ProcessName -ieq $n) { $nameMatch = $true; break }
      }
      if ($nameMatch) {
        # Tree-kill by recorded PID only; never kill by process name pattern.
        $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
        $taskkill = Join-Path (Join-Path $sysRoot 'System32') 'taskkill.exe'
        & $taskkill /T /F /PID $targetPid 2>$null | Out-Null
      }
    }
  }
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
}

function Stop-PocketAgentTask {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }
  Stop-RecordedPid -PidFile $SupervisorPidFile -ExpectedNames @('pwsh', 'powershell', 'conhost')
  Stop-RecordedPid -PidFile $ServerPidFile -ExpectedNames @('node')
}

function Initialize-SupervisorNative {
  if ('PocketAgentSupervisorNative' -as [type]) { return }
  # Pure C# 5 syntax so Windows PowerShell 5.1 (csc.exe) and PowerShell 7+
  # both compile this cleanly.
  $source = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PocketAgentSupervisorNative {
  private const uint ES_CONTINUOUS = 0x80000000;
  private const uint ES_SYSTEM_REQUIRED = 0x00000001;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JobObjectExtendedLimitInformation = 9;

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint SetThreadExecutionState(uint esFlags);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob,
    int infoType,
    IntPtr lpJobObjectInfo,
    uint cbJobObjectInfoLength
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  public static bool SetKeepAwake(bool enable) {
    uint flags = enable ? (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) : ES_CONTINUOUS;
    return SetThreadExecutionState(flags) != 0;
  }

  private static IntPtr CreateKillOnCloseJob() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return IntPtr.Zero;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)size)) {
        CloseHandle(job);
        return IntPtr.Zero;
      }
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
    return job;
  }

  private sealed class RotatingLogWriter : IDisposable {
    private readonly object gate = new object();
    private readonly string path;
    private readonly long maxBytes;
    private StreamWriter writer;
    private long bytesWritten;

    public RotatingLogWriter(string logPath, long maxLogBytes) {
      path = logPath;
      maxBytes = maxLogBytes;
      OpenStream();
    }

    private void OpenStream() {
      FileStream fs = new FileStream(
        path,
        FileMode.Append,
        FileAccess.Write,
        FileShare.ReadWrite | FileShare.Delete
      );
      bytesWritten = fs.Length;
      writer = new StreamWriter(fs, new UTF8Encoding(false));
      writer.AutoFlush = true;
    }

    public void WriteLine(string line) {
      if (line == null) return;
      lock (gate) {
        if (maxBytes > 0 && bytesWritten >= maxBytes) {
          RotateLocked();
        }
        writer.WriteLine(line);
        bytesWritten += Encoding.UTF8.GetByteCount(line) + Environment.NewLine.Length;
      }
    }

    private void RotateLocked() {
      try {
        writer.Dispose();
      } catch {
      }
      string backup = path + ".1";
      try {
        if (File.Exists(backup)) File.Delete(backup);
        if (File.Exists(path)) File.Move(path, backup);
      } catch {
      }
      OpenStream();
    }

    public void Dispose() {
      lock (gate) {
        if (writer != null) {
          try { writer.Dispose(); } catch { }
          writer = null;
        }
      }
    }
  }

  public static void AppendLogLine(string logFile, long maxLogBytes, string line) {
    using (RotatingLogWriter writer = new RotatingLogWriter(logFile, maxLogBytes)) {
      writer.WriteLine(line);
    }
  }

  public static int RunChildInJob(
    string fileName,
    string arguments,
    string workingDirectory,
    string logFile,
    long maxLogBytes,
    string serverPidFile
  ) {
    IntPtr job = CreateKillOnCloseJob();
    try {
      ProcessStartInfo psi = new ProcessStartInfo();
      psi.FileName = fileName;
      psi.Arguments = arguments;
      psi.WorkingDirectory = workingDirectory;
      psi.UseShellExecute = false;
      psi.CreateNoWindow = true;
      psi.RedirectStandardOutput = true;
      psi.RedirectStandardError = true;
      psi.StandardOutputEncoding = Encoding.UTF8;
      psi.StandardErrorEncoding = Encoding.UTF8;

      using (RotatingLogWriter log = new RotatingLogWriter(logFile, maxLogBytes))
      using (Process proc = new Process()) {
        proc.StartInfo = psi;
        proc.Start();
        if (job != IntPtr.Zero && !proc.HasExited) {
          AssignProcessToJobObject(job, proc.Handle);
        }
        if (!string.IsNullOrEmpty(serverPidFile)) {
          try { File.WriteAllText(serverPidFile, proc.Id.ToString()); } catch { }
        }

        Thread outThread = new Thread(delegate() {
          try {
            string line;
            while ((line = proc.StandardOutput.ReadLine()) != null) {
              log.WriteLine(line);
            }
          } catch {
          }
        });
        Thread errThread = new Thread(delegate() {
          try {
            string line;
            while ((line = proc.StandardError.ReadLine()) != null) {
              log.WriteLine(line);
            }
          } catch {
          }
        });
        outThread.IsBackground = true;
        errThread.IsBackground = true;
        outThread.Start();
        errThread.Start();

        proc.WaitForExit();
        outThread.Join(5000);
        errThread.Join(5000);

        if (!string.IsNullOrEmpty(serverPidFile)) {
          try { if (File.Exists(serverPidFile)) File.Delete(serverPidFile); } catch { }
        }
        return proc.ExitCode;
      }
    } finally {
      if (job != IntPtr.Zero) {
        CloseHandle(job);
      }
    }
  }
}
'@
  Add-Type -TypeDefinition $source -Language CSharp
}

function Write-SupervisorLog {
  param([string]$Message)
  $stamp = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  [PocketAgentSupervisorNative]::AppendLogLine($LogFile, $LogMaxBytes, "[$stamp] [supervisor] $Message")
}

function Invoke-Supervise {
  param(
    [bool]$KeepAwake = $false,
    [string]$NodePath = ''
  )
  Assert-Windows
  if (-not (Test-Path -LiteralPath $LogDir -PathType Container)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  }

  $node = if ($NodePath) { $NodePath } else { Find-Node }
  if ([string]::IsNullOrEmpty($node) -or -not (Test-Path -LiteralPath $node -PathType Leaf)) {
    Write-Die "node executable not found: $node"
  }

  # Mirror the macOS LaunchAgent environment: production mode, and ensure
  # node's directory and %USERPROFILE%\.local\bin are on PATH.
  $env:NODE_ENV = 'production'
  $extraDirs = @((Split-Path -Parent $node))
  if ($env:USERPROFILE) {
    $extraDirs += (Join-Path (Join-Path $env:USERPROFILE '.local') 'bin')
  }
  $pathEntries = @()
  if ($env:PATH) { $pathEntries = $env:PATH -split ';' }
  foreach ($d in $extraDirs) {
    if ($d -and ($pathEntries -notcontains $d)) {
      $env:PATH = "$d;$($env:PATH)"
      $pathEntries = @($d) + $pathEntries
    }
  }

  Initialize-SupervisorNative
  Set-Content -LiteralPath $SupervisorPidFile -Value ([string]$PID) -Encoding Ascii

  $sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
  Write-SupervisorLog "started (pid=$PID session=$sid keepAwake=$KeepAwake node=$node)"
  if ($KeepAwake) {
    [void][PocketAgentSupervisorNative]::SetKeepAwake($true)
    Write-SupervisorLog 'keep-awake enabled (SetThreadExecutionState ES_CONTINUOUS | ES_SYSTEM_REQUIRED)'
  }

  try {
    while ($true) {
      if ($KeepAwake) {
        [void][PocketAgentSupervisorNative]::SetKeepAwake($true)
      }
      Write-SupervisorLog 'launching node apps\server\dist\server.js'
      $exitCode = [PocketAgentSupervisorNative]::RunChildInJob(
        $node,
        'apps\server\dist\server.js',
        $Repo,
        $LogFile,
        $LogMaxBytes,
        $ServerPidFile
      )
      if ($exitCode -eq 0) {
        Write-SupervisorLog 'server exited cleanly (0); stopping supervisor'
        break
      }
      if ($exitCode -eq 75) {
        Write-SupervisorLog "server requested restart (exit 75); restarting in ${RestartDelaySec}s"
      } else {
        Write-SupervisorLog "server exited with code $exitCode; restarting in ${RestartDelaySec}s"
      }
      Start-Sleep -Seconds $RestartDelaySec
    }
  } finally {
    if ($KeepAwake) {
      [void][PocketAgentSupervisorNative]::SetKeepAwake($false)
    }
    Stop-RecordedPid -PidFile $ServerPidFile -ExpectedNames @('node')
    Remove-Item -LiteralPath $SupervisorPidFile -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-InstallToConsole {
  Assert-Windows
  if (-not (Test-IsAdmin)) {
    Write-Die 'installing the SYSTEM return-to-console task requires an elevated (Run as Administrator) PowerShell prompt.'
  }

  $userId = Get-TargetUserId
  $xml = Render-ToConsoleTaskXml
  Register-ScheduledTask -TaskName $ToConsoleTaskName -Xml $xml -Force | Out-Null

  # Grant only the owning user Read+Execute (GRGX) on the SYSTEM task so both
  # `pocketagent-task.ps1 to-console` and the non-elevated PocketAgent server
  # can trigger it without UAC prompts or argument injection.
  $account = New-Object System.Security.Principal.NTAccount($userId)
  $userSid = $account.Translate([System.Security.Principal.SecurityIdentifier]).Value
  $svc = New-Object -ComObject 'Schedule.Service'
  $svc.Connect()
  $folder = $svc.GetFolder('\')
  $regTask = $folder.GetTask($ToConsoleTaskName)
  $sddl = $regTask.GetSecurityDescriptor(0xF)
  $ace = "(A;;GRGX;;;$userSid)"
  if ($sddl -notlike "*$ace*") {
    if ($sddl -match 'S:\(') {
      $newSddl = $sddl -replace 'S:\(', "${ace}S:("
    } else {
      $newSddl = $sddl + $ace
    }
    $regTask.SetSecurityDescriptor($newSddl, 0)
  }

  Write-Info "Installed SYSTEM task '$ToConsoleTaskName' for user $userId (SID $userSid)."
  Write-Info "Run it after closing RDP with: $ScriptPath to-console"
}

function Invoke-UninstallToConsole {
  Assert-Windows
  if (-not (Test-IsAdmin)) {
    Write-Die 'removing the SYSTEM return-to-console task requires an elevated (Run as Administrator) PowerShell prompt.'
  }
  $existing = Get-ScheduledTask -TaskName $ToConsoleTaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Stop-ScheduledTask -TaskName $ToConsoleTaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $ToConsoleTaskName -Confirm:$false
    Write-Info "Removed SYSTEM task '$ToConsoleTaskName'."
  } else {
    Write-Info "Task '$ToConsoleTaskName' is not installed."
  }
}

function Invoke-ToConsole {
  Assert-Windows
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
  $schtasks = Join-Path (Join-Path $sysRoot 'System32') 'schtasks.exe'
  & $schtasks /Query /TN "\$ToConsoleTaskName" 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Die "Task '$ToConsoleTaskName' is not installed. Run '$ScriptPath install-to-console' once from an elevated (Administrator) PowerShell prompt."
  }
  & $schtasks /Run /TN "\$ToConsoleTaskName" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Die "Failed to trigger task '$ToConsoleTaskName' (exit $LASTEXITCODE)."
  }
  Start-Sleep -Seconds 2
  Write-Info "Triggered '$ToConsoleTaskName' to reattach the user session to the physical console."
}

function Invoke-Install {
  param(
    [bool]$KeepAwake = $false,
    [bool]$WithToConsole = $false
  )
  Assert-Windows
  if ($WithToConsole -and -not (Test-IsAdmin)) {
    Write-Die 'install -WithToConsole requires an elevated (Run as Administrator) PowerShell prompt. Re-run elevated, or run install without -WithToConsole and run install-to-console separately.'
  }
  Invoke-Preflight

  if (-not (Test-Path -LiteralPath $LogDir -PathType Container)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  }

  $xml = Render-MainTaskXml -KeepAwake $KeepAwake

  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Info "Stopping the running $TaskName task..."
    Stop-PocketAgentTask
  }

  Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null

  try {
    Start-ScheduledTask -TaskName $TaskName
  } catch {
    Write-Warn "Registered task '$TaskName', but could not start it right now ($($_.Exception.Message)). It will start automatically when you sign in to the desktop."
  }

  Write-Info "Installed scheduled task '$TaskName' (LogonType=InteractiveToken, RunLevel=LeastPrivilege)"
  Write-Info "Logs: $LogFile"
  Write-Info "Check it with: $ScriptPath status"

  if ($WithToConsole) {
    Invoke-InstallToConsole
  } else {
    $tc = Get-ScheduledTask -TaskName $ToConsoleTaskName -ErrorAction SilentlyContinue
    if (-not $tc) {
      Write-Info "Tip: if you ever RDP into this PC, run '$ScriptPath install-to-console' once from an elevated PowerShell prompt to enable the return-to-console helper."
    }
  }
}

function Invoke-Uninstall {
  Assert-Windows
  Stop-PocketAgentTask
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  Write-Info "Removed '$TaskName'. Logs are left in $LogDir."

  $tc = Get-ScheduledTask -TaskName $ToConsoleTaskName -ErrorAction SilentlyContinue
  if ($tc) {
    if (Test-IsAdmin) {
      Unregister-ScheduledTask -TaskName $ToConsoleTaskName -Confirm:$false
      Write-Info "Also removed SYSTEM task '$ToConsoleTaskName'."
    } else {
      Write-Info "Note: SYSTEM task '$ToConsoleTaskName' is still registered. Run '$ScriptPath uninstall-to-console' from an elevated PowerShell prompt to remove it."
    }
  }
}

function Invoke-Restart {
  Assert-Windows
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Die "Task '$TaskName' is not installed. Run: $ScriptPath install"
  }
  Stop-PocketAgentTask
  Start-ScheduledTask -TaskName $TaskName
  Write-Info "Restarted '$TaskName'."
}

function Invoke-Status {
  Assert-Windows
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Info "${TaskName}: not installed"
    exit 1
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Info "task: $TaskName"
  Write-Info "state: $($task.State)"
  Write-Info "last run time: $($info.LastRunTime)"
  Write-Info "last task result: $($info.LastTaskResult)"
  if (Test-Path -LiteralPath $SupervisorPidFile -PathType Leaf) {
    $spid = (Get-Content -LiteralPath $SupervisorPidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    Write-Info "supervisor pid: $spid"
  }
  if (Test-Path -LiteralPath $ServerPidFile -PathType Leaf) {
    $npid = (Get-Content -LiteralPath $ServerPidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    Write-Info "server pid: $npid"
  }
  $tc = Get-ScheduledTask -TaskName $ToConsoleTaskName -ErrorAction SilentlyContinue
  Write-Info "to-console helper: $(if ($tc) { 'installed' } else { 'not installed' })"

  $hostVal = Get-EnvValue 'HOST'
  if ([string]::IsNullOrWhiteSpace($hostVal)) { $hostVal = '127.0.0.1' }
  $portVal = Get-EnvValue 'PORT'
  if ([string]::IsNullOrWhiteSpace($portVal)) { $portVal = '8787' }
  if ($hostVal -eq '0.0.0.0' -or $hostVal -eq '::') { $hostVal = '127.0.0.1' }
  if ($hostVal -like '*:*') { $hostVal = "[$hostVal]" }
  $url = "http://${hostVal}:${portVal}/health"
  try {
    $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3
    Write-Info $resp.Content
  } catch {
    Write-Warn "$url did not answer"
  }
}

function Invoke-Logs {
  if (-not (Test-Path -LiteralPath $LogFile -PathType Leaf)) {
    Write-Die "Log file not found: $LogFile"
  }
  Get-Content -LiteralPath $LogFile -Tail 200 -Wait
}

function Show-Usage {
  Write-Output 'Usage:'
  Write-Output '  scripts\windows\pocketagent-task.ps1 install [-KeepAwake] [-WithToConsole]'
  Write-Output '  scripts\windows\pocketagent-task.ps1 uninstall'
  Write-Output '  scripts\windows\pocketagent-task.ps1 restart | status | logs'
  Write-Output '  scripts\windows\pocketagent-task.ps1 render [-KeepAwake] [-ToConsole]'
  Write-Output '  scripts\windows\pocketagent-task.ps1 install-to-console | uninstall-to-console | to-console'
}

function Main {
  param([string[]]$CliArgs)
  $cmd = if ($CliArgs -and $CliArgs.Count -gt 0) { $CliArgs[0] } else { '' }
  $rest = if ($CliArgs -and $CliArgs.Count -gt 1) { $CliArgs[1..($CliArgs.Count - 1)] } else { @() }

  $keepAwake = $false
  $withToConsole = $false
  $toConsole = $false
  $nodePath = ''

  for ($i = 0; $i -lt $rest.Count; $i++) {
    $a = $rest[$i]
    switch -Regex ($a) {
      '^(?i)(--keep-awake|-KeepAwake)$' { $keepAwake = $true }
      '^(?i)(--with-to-console|-WithToConsole)$' { $withToConsole = $true }
      '^(?i)(--to-console|-ToConsole)$' { $toConsole = $true }
      '^(?i)(--node-path|-NodePath)$' {
        if ($i + 1 -ge $rest.Count) { Write-Die "missing value for $a" }
        $i++
        $nodePath = $rest[$i]
      }
      default { Write-Die "unknown option: $a" }
    }
  }

  switch ($cmd) {
    'install' { Invoke-Install -KeepAwake $keepAwake -WithToConsole $withToConsole }
    'uninstall' { Invoke-Uninstall }
    'restart' { Invoke-Restart }
    'status' { Invoke-Status }
    'logs' { Invoke-Logs }
    'render' {
      if ($toConsole) {
        Write-Output (Render-ToConsoleTaskXml)
      } else {
        Write-Output (Render-MainTaskXml -KeepAwake $keepAwake)
      }
    }
    'install-to-console' { Invoke-InstallToConsole }
    'uninstall-to-console' { Invoke-UninstallToConsole }
    'to-console' { Invoke-ToConsole }
    'supervise' { Invoke-Supervise -KeepAwake $keepAwake -NodePath $nodePath }
    default { Show-Usage; exit 2 }
  }
}

if ($env:PA_TASK_SOURCE_ONLY -ne '1') {
  Main -CliArgs $args
}
