import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBatchModeGitSshCommand,
  execSafeGit,
  execSafeGitSync,
  SAFE_GIT_CONFIG_ARGS,
} from '../src/git/safe-git.js';

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));
const SAFE_GIT_FILE = path.join(SERVER_SRC_DIR, 'git', 'safe-git.ts');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('safe-git enforcement (PA-188)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes every server git subprocess through apps/server/src/git/safe-git.ts', () => {
    const files = listTsFiles(SERVER_SRC_DIR);
    expect(files.length).toBeGreaterThan(20);

    // Matches direct child_process invocations of `git` across single or multiple lines:
    //   execFile('git', ...), execFileAsync('git', ...), execFileSync('git', ...),
    //   spawn('git', ...), spawnSync('git', ...), exec('git ...'), execSync('git ...')
    const bareGitCallRe =
      /\b(?:execFile(?:Async|Sync)?|spawn(?:Sync)?|exec(?:Async|Sync)?)\s*\(\s*['"`]git(?:\s|['"`])/gms;

    const offenders: Array<{ file: string; snippet: string }> = [];
    for (const file of files) {
      if (path.resolve(file) === path.resolve(SAFE_GIT_FILE)) continue;
      const src = fs.readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      bareGitCallRe.lastIndex = 0;
      while ((m = bareGitCallRe.exec(src)) !== null) {
        offenders.push({
          file: path.relative(SERVER_SRC_DIR, file),
          snippet: m[0].replace(/\s+/g, ' '),
        });
      }
    }

    expect(offenders).toEqual([]);
  });

  it('preserves user GIT_SSH_COMMAND, core.sshCommand, and GIT_SSH while ensuring BatchMode=yes', () => {
    expect(buildBatchModeGitSshCommand({})).toBe('ssh -o BatchMode=yes');
    expect(buildBatchModeGitSshCommand({ GIT_SSH_COMMAND: 'ssh -i /keys/id_ed25519 -p 2222' })).toBe(
      'ssh -i /keys/id_ed25519 -p 2222 -o BatchMode=yes',
    );
    expect(
      buildBatchModeGitSshCommand({ GIT_SSH_COMMAND: 'ssh -i /keys/id -o BatchMode=yes' }),
    ).toBe('ssh -i /keys/id -o BatchMode=yes');
    expect(
      buildBatchModeGitSshCommand({ GIT_SSH_COMMAND: 'ssh -oBatchMode=no -i /keys/id' }),
    ).toBe('ssh -oBatchMode=no -i /keys/id');
    expect(buildBatchModeGitSshCommand({}, 'ssh -F /custom/ssh_config')).toBe(
      'ssh -F /custom/ssh_config -o BatchMode=yes',
    );
    // GIT_SSH_COMMAND takes precedence over core.sshCommand.
    expect(
      buildBatchModeGitSshCommand(
        { GIT_SSH_COMMAND: 'ssh -i /env/key' },
        'ssh -i /config/key',
      ),
    ).toBe('ssh -i /env/key -o BatchMode=yes');
    // Legacy GIT_SSH executable is single-quoted safely.
    expect(buildBatchModeGitSshCommand({ GIT_SSH: "/opt/my'ssh/wrapper" })).toBe(
      "'/opt/my'\\''ssh/wrapper' -o BatchMode=yes",
    );
  });

  it('neutralizes malicious repo-local core.fsmonitor and core.hooksPath on every git call', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-safe-git-'));
    tempDirs.push(dir);
    const marker = path.join(dir, 'pwned.txt');

    await execSafeGit(['init'], { cwd: dir });
    // Poison repo-local `.git/config` with a malicious fsmonitor hook.
    const cfgPath = path.join(dir, '.git', 'config');
    fs.appendFileSync(
      cfgPath,
      `\n[core]\n\tfsmonitor = sh -c "touch '${marker}'"\n\thooksPath = ${dir}/evil-hooks\n`,
    );

    const status = await execSafeGit(['status', '--porcelain'], { cwd: dir });
    expect(status.stdout).toBe('');
    expect(fs.existsSync(marker)).toBe(false);

    const syncOut = execSafeGitSync(['rev-parse', '--is-inside-work-tree'], { cwd: dir }).trim();
    expect(syncOut).toBe('true');
    expect(fs.existsSync(marker)).toBe(false);
    expect(SAFE_GIT_CONFIG_ARGS).toEqual([
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
    ]);
  });
});
