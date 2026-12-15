import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const DEPLOY_SH = path.join(REPO_ROOT, 'deploy.sh');
const DEPLOY_HOLDER_SH = path.join(REPO_ROOT, 'deploy-holder.sh');
const DEPLOY_PS1 = path.join(REPO_ROOT, 'deploy.ps1');

const hasPwsh = (() => {
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
  });
  return probe.status === 0;
})();

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(dir: string, name: string, content: string): string {
  const target = path.join(dir, name);
  fs.writeFileSync(target, content, { mode: 0o755 });
  return target;
}

function runBash(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('deploy scripts invariants', () => {
  it('keeps deploy.sh and deploy-holder.sh LF-only and executable', () => {
    for (const file of [DEPLOY_SH, DEPLOY_HOLDER_SH]) {
      const buf = fs.readFileSync(file);
      expect(buf.includes(0x0d)).toBe(false);
      const mode = fs.statSync(file).mode;
      expect(mode & 0o111).toBeGreaterThan(0);
    }
  });

  it('keeps deploy.ps1 LF-only and pure ASCII', () => {
    const buf = fs.readFileSync(DEPLOY_PS1);
    expect(buf.includes(0x0d)).toBe(false);
    for (let i = 0; i < buf.length; i++) {
      expect(buf[i]).toBeLessThanOrEqual(0x7f);
    }
  });

  it.skipIf(!hasPwsh)('parses deploy.ps1 cleanly and supports -Help in pwsh', () => {
    const help = execFileSync('pwsh', ['-NoProfile', '-File', DEPLOY_PS1, '-Help'], {
      encoding: 'utf8',
    });
    expect(help).toContain('deploy.ps1');
    expect(help).toContain('-NoPull');
  });
});

describe.skipIf(process.platform === 'win32')('deploy.sh and deploy-holder.sh (POSIX bash)', () => {
  it('passes bash -n syntax check for both scripts', () => {
    execFileSync('bash', ['-n', DEPLOY_SH], { encoding: 'utf8' });
    execFileSync('bash', ['-n', DEPLOY_HOLDER_SH], { encoding: 'utf8' });
  });

  it('prints help and rejects unknown flags with exit 2', () => {
    const deployHelp = execFileSync('bash', [DEPLOY_SH, '--help'], { encoding: 'utf8' });
    expect(deployHelp).toContain('Deploys the PocketAgent server');

    const holderHelp = execFileSync('bash', [DEPLOY_HOLDER_SH, '--help'], { encoding: 'utf8' });
    expect(holderHelp).toContain('./deploy-holder.sh --no-pull');

    const badDeploy = spawnSync('bash', [DEPLOY_SH, '--bogus'], { encoding: 'utf8' });
    expect(badDeploy.status).toBe(2);

    const badHolder = spawnSync('bash', [DEPLOY_HOLDER_SH, '--bogus'], { encoding: 'utf8' });
    expect(badHolder.status).toBe(2);
  });

  it('resolves HOST/PORT from .env with loopback and IPv6 handling', () => {
    const tmp = makeTempDir('pa-deploy-env-');
    try {
      const envFile = path.join(tmp, '.env');
      const resolveUrl = (envContent?: string) => {
        if (envContent === undefined) {
          fs.rmSync(envFile, { force: true });
        } else {
          fs.writeFileSync(envFile, envContent);
        }
        return execFileSync(
          'bash',
          ['-c', `PA_DEPLOY_SOURCE_ONLY=1 source "${DEPLOY_SH}" && resolve_base_url`],
          {
            encoding: 'utf8',
            env: { ...process.env, PA_ENV_FILE: envFile },
          },
        ).trim();
      };

      expect(resolveUrl(undefined)).toBe('http://127.0.0.1:8787');
      expect(resolveUrl('HOST=0.0.0.0\nPORT=9000\n')).toBe('http://127.0.0.1:9000');
      expect(resolveUrl("HOST='::'\r\nPORT=\"8788\"\r\n")).toBe('http://127.0.0.1:8788');
      expect(resolveUrl('HOST=::1\nPORT=8787\n')).toBe('http://[::1]:8787');
      expect(resolveUrl('HOST="100.64.0.10"\nPORT=8787\n')).toBe('http://100.64.0.10:8787');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifies served index.html asset hash against dist on Linux', async () => {
    if (process.platform !== 'linux') return;

    const tmp = makeTempDir('pa-deploy-e2e-');
    const binDir = path.join(tmp, 'bin');
    const webDist = path.join(tmp, 'web-dist');
    const assetsDir = path.join(webDist, 'assets');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    const jsName = '/assets/index-test123.js';
    fs.writeFileSync(path.join(webDist, 'index.html'), `<script src="${jsName}"></script>\n`);
    fs.writeFileSync(path.join(webDist, 'assets', 'index-test123.js'), 'console.log(1);\n');

    let servedJs = jsName;
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><script type="module" src="${servedJs}"></script></html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const envFile = path.join(tmp, '.env');
      fs.writeFileSync(
        envFile,
        `HOST=127.0.0.1\nPORT=${port}\nPOCKETAGENT_WEB_DIST=${webDist}\n`,
      );

      const logFile = path.join(tmp, 'calls.log');
      writeExecutable(binDir, 'git', `#!/usr/bin/env bash\necho "git $*" >> "${logFile}"\n`);
      writeExecutable(binDir, 'pnpm', `#!/usr/bin/env bash\necho "pnpm $*" >> "${logFile}"\n`);
      writeExecutable(
        binDir,
        'systemctl',
        `#!/usr/bin/env bash\necho "systemctl $*" >> "${logFile}"\nif [ "$2" = "status" ]; then echo "● pocketagent.service - active"; fi\n`,
      );

      const okRes = await runBash([DEPLOY_SH], {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        PA_ENV_FILE: envFile,
      });

      expect(okRes.status).toBe(0);
      expect(okRes.stdout).toContain(`==> OK: deployed and serving ${jsName}`);
      const calls = fs.readFileSync(logFile, 'utf8');
      expect(calls).toContain('git pull --ff-only');
      expect(calls).toContain('pnpm install');
      expect(calls).toContain('pnpm build');
      expect(calls).toContain('systemctl --user restart pocketagent');

      // Now simulate a stale asset served after restart; deploy.sh must fail.
      servedJs = '/assets/index-stale999.js';
      const staleRes = await runBash([DEPLOY_SH, '--no-pull'], {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        PA_ENV_FILE: envFile,
      });
      expect(staleRes.status).toBe(1);
      expect(staleRes.stderr).toContain('index-stale999.js');
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
