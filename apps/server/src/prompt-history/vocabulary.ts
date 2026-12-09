import fs from 'node:fs/promises';
import path from 'node:path';
import type { PromptVocabularyResponse } from '@pocketagent/protocol';
import { execSafeGit } from '../git/safe-git.js';

export const MAX_VOCAB_FILES = 2000;
export const MAX_VOCAB_BRANCHES = 100;
const MAX_WALK_DEPTH = 5;
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  '.worktrees',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);

async function listGitFiles(projectDir: string, maxFiles: number): Promise<string[] | null> {
  try {
    const { stdout } = await execSafeGit(['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: projectDir,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
    const files: string[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('.worktrees/') || trimmed.includes('/.worktrees/')) continue;
      files.push(trimmed);
      if (files.length >= maxFiles) break;
    }
    return files;
  } catch {
    return null;
  }
}

async function listWalkedFiles(projectDir: string, maxFiles: number): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentAbs: string, relPrefix: string, depth: number): Promise<void> {
    if (files.length >= maxFiles || depth > MAX_WALK_DEPTH) return;
    let dirents;
    try {
      dirents = await fs.readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirents) {
      if (files.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(currentAbs, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  }

  await walk(projectDir, '', 0);
  return files;
}

async function listGitBranches(projectDir: string, maxBranches: number): Promise<string[]> {
  try {
    const { stdout } = await execSafeGit(
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'],
      {
        cwd: projectDir,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      },
    );
    const branches: string[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      branches.push(trimmed);
      if (branches.length >= maxBranches) break;
    }
    return branches;
  } catch {
    return [];
  }
}

/**
 * Collects bounded relative file paths and local git branch names for a
 * validated project/session working directory. Intended to be loaded once when
 * opening a session or project so browser-side mid-word completion never makes
 * network requests while typing.
 */
export async function collectProjectVocabulary(
  projectDir: string,
  options: { maxFiles?: number; maxBranches?: number } = {},
): Promise<PromptVocabularyResponse> {
  const maxFiles = options.maxFiles ?? MAX_VOCAB_FILES;
  const maxBranches = options.maxBranches ?? MAX_VOCAB_BRANCHES;
  const [gitFiles, branches] = await Promise.all([
    listGitFiles(projectDir, maxFiles),
    listGitBranches(projectDir, maxBranches),
  ]);
  const files = gitFiles !== null ? gitFiles : await listWalkedFiles(projectDir, maxFiles);
  return { files, branches };
}
