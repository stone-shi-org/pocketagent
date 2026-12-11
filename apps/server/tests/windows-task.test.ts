import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// scripts/windows/pocketagent-task.ps1 can only install on Windows, and pwsh is
// not guaranteed to be installed on Linux CI hosts. We pin the script's static
// invariants and XML templates unconditionally (running anywhere), and also
// execute `render` directly whenever `pwsh` is available on PATH.
const SCRIPT = path.resolve(import.meta.dirname, '../../../scripts/windows/pocketagent-task.ps1');
const SCRIPT_TEXT = fs.readFileSync(SCRIPT, 'utf8');

const hasPwsh = (() => {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  return probe.status === 0;
})();

function extractHereString(fnName: string): string {
  const fnRe = new RegExp(`function ${fnName}\\b[\\s\\S]*?return @"\\n([\\s\\S]*?)\\n"@`);
  const match = fnRe.exec(SCRIPT_TEXT);
  if (!match?.[1]) {
    throw new Error(`Could not locate @"..."@ template in ${fnName}`);
  }
  return match[1];
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderMainTemplate(opts: {
  user?: string;
  conhost?: string;
  pwsh?: string;
  repo?: string;
  node?: string;
  keepAwake?: boolean;
} = {}): string {
  const user = opts.user ?? 'WORKSTATION\\pa';
  const conhost = opts.conhost ?? 'C:\\Windows\\System32\\conhost.exe';
  const pwsh = opts.pwsh ?? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const repo = opts.repo ?? 'C:\\src\\pocketagent';
  const node = opts.node ?? 'C:\\Program Files\\nodejs\\node.exe';
  const taskScript = `${repo}\\scripts\\windows\\pocketagent-task.ps1`;
  let supArgs = `--headless "${pwsh}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${taskScript}" supervise -NodePath "${node}"`;
  if (opts.keepAwake) {
    supArgs = `${supArgs} -KeepAwake`;
  }
  return extractHereString('Render-MainTaskXml')
    .replace(/\$eUser/g, xmlEscape(user))
    .replace(/\$eConhost/g, xmlEscape(conhost))
    .replace(/\$eArgs/g, xmlEscape(supArgs))
    .replace(/\$eRepo/g, xmlEscape(repo));
}

function renderToConsoleTemplate(user = 'WORKSTATION\\pa'): string {
  const shortUser = user.includes('\\') ? user.slice(user.lastIndexOf('\\') + 1) : user;
  const winPs = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const inlineMatch = /\$inlineCmd = "([^"]+)"/.exec(SCRIPT_TEXT);
  if (!inlineMatch?.[1]) {
    throw new Error('Could not locate $inlineCmd in Render-ToConsoleTaskXml');
  }
  const inlineCmd = inlineMatch[1]
    .replace(/`\$/g, '$')
    .replace(/\$shortUser/g, shortUser);
  const cmdArgs = `-NoProfile -NonInteractive -WindowStyle Hidden -Command "${inlineCmd}"`;
  return extractHereString('Render-ToConsoleTaskXml')
    .replace(/\$eWinPs/g, xmlEscape(winPs))
    .replace(/\$eArgs/g, xmlEscape(cmdArgs))
    .replace(/\$eDesc/g, xmlEscape(`PocketAgent return-to-console helper for ${user} (PA-273)`));
}

function xmlTag(xml: string, tag: string): string | undefined {
  return new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1];
}

function runPwshRender(args: string[] = [], env: Record<string, string> = {}): string {
  return execFileSync('pwsh', ['-NoProfile', '-File', SCRIPT, 'render', ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PA_NODE: 'C:\\Program Files\\nodejs\\node.exe',
      PA_PWSH: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      PA_CONHOST: 'C:\\Windows\\System32\\conhost.exe',
      PA_REPO: 'C:\\src\\pocketagent',
      PA_USER: 'WORKSTATION\\pa',
      ...env,
    },
  });
}

describe('Windows Task Scheduler script (PA-273)', () => {
  it('uses LF line endings and pure ASCII for PowerShell 5.1 UTF-8-no-BOM compatibility', () => {
    expect(SCRIPT_TEXT).not.toContain('\r');
    // Windows PowerShell 5.1 reads UTF-8 files without a BOM as ANSI
    // (Windows-1252), so non-ASCII characters in strings would corrupt.
    for (let i = 0; i < SCRIPT_TEXT.length; i++) {
      expect(SCRIPT_TEXT.charCodeAt(i)).toBeLessThanOrEqual(0x7f);
    }
  });

  it('avoids PowerShell 7-only syntax outside the embedded C# Add-Type block', () => {
    // Strip the C# here-string (`@' ... '@`) and `#` comment lines before checking PS syntax.
    const psOnly = SCRIPT_TEXT
      .replace(/@'\n[\s\S]*?\n'@/g, '')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(psOnly).not.toMatch(/\?\?/);
    expect(psOnly).not.toMatch(/&&/);
    expect(psOnly).not.toMatch(/\|\|/);
  });

  it('renders a per-user interactive logon task launched headless via conhost.exe', () => {
    const xml = renderMainTemplate();
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-16"\?>/);
    expect(xml).toContain('xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"');
    expect(xml).toContain('<LogonTrigger>');
    expect(xmlTag(xml, 'LogonType')).toBe('InteractiveToken');
    expect(xmlTag(xml, 'RunLevel')).toBe('LeastPrivilege');
    // Task Scheduler defaults to killing tasks after 72h unless PT0S is set.
    expect(xmlTag(xml, 'ExecutionTimeLimit')).toBe('PT0S');
    expect(xmlTag(xml, 'DisallowStartIfOnBatteries')).toBe('false');
    expect(xmlTag(xml, 'StopIfGoingOnBatteries')).toBe('false');
    expect(xmlTag(xml, 'MultipleInstancesPolicy')).toBe('IgnoreNew');
    expect(xmlTag(xml, 'AllowStartOnDemand')).toBe('true');
    // Headless launch via conhost.exe --headless avoids Windows 11 Terminal taskbar entry.
    expect(xmlTag(xml, 'Command')).toBe('C:\\Windows\\System32\\conhost.exe');
    expect(xmlTag(xml, 'Arguments')).toContain('--headless &quot;C:\\Program Files\\PowerShell\\7\\pwsh.exe&quot;');
    expect(xmlTag(xml, 'Arguments')).toContain('supervise -NodePath &quot;C:\\Program Files\\nodejs\\node.exe&quot;');
    expect(xmlTag(xml, 'Arguments')).not.toContain('-KeepAwake');
    expect(xmlTag(xml, 'WorkingDirectory')).toBe('C:\\src\\pocketagent');
    // Never embed tokens or .env values in the task XML.
    expect(xml).not.toMatch(/POCKETAGENT_/);
  });

  it('adds -KeepAwake to the rendered task arguments when requested', () => {
    const xml = renderMainTemplate({ keepAwake: true });
    expect(xmlTag(xml, 'Arguments')).toContain('supervise -NodePath &quot;C:\\Program Files\\nodejs\\node.exe&quot; -KeepAwake');
  });

  it('XML-escapes special characters in paths and usernames', () => {
    const xml = renderMainTemplate({
      repo: 'C:\\src\\a&b<c>',
      user: 'HOST\\a&b',
    });
    expect(xmlTag(xml, 'WorkingDirectory')).toBe('C:\\src\\a&amp;b&lt;c&gt;');
    expect(xmlTag(xml, 'UserId')).toBe('HOST\\a&amp;b');
  });

  it('renders the SYSTEM return-to-console task without invalid LogonType or caller arguments', () => {
    const xml = renderToConsoleTemplate('WORKSTATION\\pa');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-16"\?>/);
    expect(xml).toContain('<Triggers />');
    // NT AUTHORITY\SYSTEM SID; Task Scheduler schema omits LogonType for S-1-5-18.
    expect(xmlTag(xml, 'UserId')).toBe('S-1-5-18');
    expect(xmlTag(xml, 'RunLevel')).toBe('HighestAvailable');
    expect(xml).not.toContain('<LogonType>');
    expect(xmlTag(xml, 'AllowStartOnDemand')).toBe('true');
    expect(xmlTag(xml, 'Command')).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const args = xmlTag(xml, 'Arguments') ?? '';
    expect(args).toContain('query.exe');
    expect(args).toContain('tscon.exe');
    expect(args).toContain('/dest:console');
    expect(args).toContain('&apos;pa&apos;');
    // Verify the -Command wrapper has exactly one pair of outer quotes (no unescaped inner quotes).
    const quoteCount = (args.match(/&quot;/g) ?? []).length;
    expect(quoteCount).toBe(2);
  });

  it('implements the supervisor loop contract, Job Object tree-kill, log rotation, keep-awake, and preflight checks', () => {
    // Subcommands + macOS flag aliases
    for (const cmd of [
      "'install'",
      "'uninstall'",
      "'restart'",
      "'status'",
      "'logs'",
      "'render'",
      "'install-to-console'",
      "'uninstall-to-console'",
      "'to-console'",
      "'supervise'",
    ]) {
      expect(SCRIPT_TEXT).toContain(cmd);
    }
    expect(SCRIPT_TEXT).toContain('--keep-awake');
    expect(SCRIPT_TEXT).toContain('-KeepAwake');

    // Supervisor exit policy: exit 0 stops, exit 75 or crash restarts after 5s
    expect(SCRIPT_TEXT).toContain('if ($exitCode -eq 0)');
    expect(SCRIPT_TEXT).toContain('if ($exitCode -eq 75)');
    expect(SCRIPT_TEXT).toContain('Start-Sleep -Seconds $RestartDelaySec');

    // Logs under %LOCALAPPDATA%\PocketAgent\server.log with rotation + shared reading
    expect(SCRIPT_TEXT).toContain("Join-Path $env:LOCALAPPDATA 'PocketAgent'");
    expect(SCRIPT_TEXT).toContain("Join-Path $LogDir 'server.log'");
    expect(SCRIPT_TEXT).toContain('FileShare.ReadWrite | FileShare.Delete');
    expect(SCRIPT_TEXT).toContain('path + ".1"');

    // Tree-kill via Job Object (KILL_ON_JOB_CLOSE) and recorded-PID taskkill /T /F
    expect(SCRIPT_TEXT).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000');
    expect(SCRIPT_TEXT).toContain('AssignProcessToJobObject');
    expect(SCRIPT_TEXT).toContain('& $taskkill /T /F /PID $targetPid');

    // Keep-awake via SetThreadExecutionState
    expect(SCRIPT_TEXT).toContain('SetThreadExecutionState');
    expect(SCRIPT_TEXT).toContain('ES_CONTINUOUS | ES_SYSTEM_REQUIRED');

    // Preflight checks: dist/server.js, .env, token, Node >= 22, loopback HOST warning, interactive session warning
    expect(SCRIPT_TEXT).toContain('Test-InteractiveSession');
    expect(SCRIPT_TEXT).toContain('POCKETAGENT_AUTH_TOKEN');
    expect(SCRIPT_TEXT).toContain('$major -lt 22');
    expect(SCRIPT_TEXT).toContain("if ($hostVal -in @('127.0.0.1', 'localhost', '::1'))");

    // Scoped SDDL ACL on PocketAgentToConsole (owning user SID only, before SACL if present)
    expect(SCRIPT_TEXT).toContain('(A;;GRGX;;;$userSid)');
    expect(SCRIPT_TEXT).toContain('SetSecurityDescriptor');
  });

  describe.runIf(hasPwsh)('live pwsh render execution', () => {
    it('renders valid main and to-console task XML via pwsh', () => {
      const mainXml = runPwshRender();
      expect(xmlTag(mainXml, 'LogonType')).toBe('InteractiveToken');
      expect(xmlTag(mainXml, 'RunLevel')).toBe('LeastPrivilege');
      expect(xmlTag(mainXml, 'Command')).toBe('C:\\Windows\\System32\\conhost.exe');
      expect(xmlTag(mainXml, 'Arguments')).toContain('--headless');
      expect(mainXml).not.toMatch(/POCKETAGENT_/);

      const awakeXml = runPwshRender(['--keep-awake']);
      expect(xmlTag(awakeXml, 'Arguments')).toContain('-KeepAwake');

      const consoleXml = runPwshRender(['--to-console']);
      expect(xmlTag(consoleXml, 'UserId')).toBe('S-1-5-18');
      expect(xmlTag(consoleXml, 'Arguments')).toContain('/dest:console');
    });

    it('XML-escapes paths when executed via pwsh', () => {
      const xml = runPwshRender([], { PA_REPO: 'C:\\src\\a&b<c>' });
      expect(xmlTag(xml, 'WorkingDirectory')).toBe('C:\\src\\a&amp;b&lt;c&gt;');
    });

    it('refuses to install anywhere but Windows', () => {
      if (process.platform === 'win32') return;
      expect(() =>
        execFileSync('pwsh', ['-NoProfile', '-File', SCRIPT, 'install'], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      ).toThrow(/for Windows/);
    });
  });
});
