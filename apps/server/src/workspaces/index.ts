import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { WorkspaceEntry } from '@pocketagent/protocol';
import {
  canonicalizePath,
  canonicalPathKey,
  isContained,
  pathModuleFor,
  type PathIdentityOptions,
} from '../path-identity.js';

export { isContained };

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError';
  constructor(
    message: string,
    readonly code: 'not_found' | 'forbidden' | 'not_a_directory' | 'invalid',
  ) {
    super(message);
  }
}

/** Reject NUL bytes and other things that have no business in a path. */
function assertWellFormed(requested: string): void {
  if (requested.includes('\0')) {
    throw new WorkspaceError('Path contains a NUL byte.', 'invalid');
  }
  if (requested.trim().length === 0) {
    throw new WorkspaceError('Path is empty.', 'invalid');
  }
}

/**
 * The folders agents may run in.
 *
 * These used to be fixed in the environment. They are now a list the user
 * curates from the UI, stored in the database and seeded from configuration on
 * first run — a static list could not express "add this repo I just cloned"
 * without an ssh session and a restart.
 *
 * What did *not* change is the check itself: a session's working directory must
 * still resolve inside one of these. The browser cannot name an arbitrary path
 * and have an agent started there; it can only name one of the folders someone
 * deliberately added. That is a weaker boundary than a fixed allowlist and it
 * is worth being clear about, but it is the boundary the feature asks for, and
 * adding a folder stays an explicit, separately audited act.
 */
export class WorkspaceRegistry {
  private roots: string[];
  private readonly platform: NodeJS.Platform;
  private readonly pathOpts: PathIdentityOptions;

  constructor(
    seed: readonly string[],
    private readonly store?: WorkspaceStore,
    opts?: PathIdentityOptions,
  ) {
    this.platform = opts?.platform ?? process.platform;
    this.pathOpts = opts ?? { platform: this.platform };
    const loaded = store ? store.load([...seed]) : [...seed];
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const root of loaded) {
      const key = canonicalPathKey(root, this.pathOpts);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(root);
    }
    this.roots = deduped;
  }

  getRoots(): readonly string[] {
    return this.roots;
  }

  hasRoot(targetPath: string): boolean {
    const key = canonicalPathKey(targetPath, this.pathOpts);
    return this.roots.some((r) => canonicalPathKey(r, this.pathOpts) === key);
  }

  private realpathExisting(absolute: string): string {
    const realpathFn =
      this.pathOpts.realpathSync ??
      (this.platform === 'win32' ? fsSync.realpathSync.native : fsSync.realpathSync);
    const real = realpathFn(absolute);
    return canonicalizePath(real, { ...this.pathOpts, realpathSync: () => real });
  }

  /**
   * Add a folder. Any absolute directory on this host is allowed — that is the
   * point — but it must exist, be a directory, and be readable, and `/` is
   * refused because "every file on the machine" is never a project.
   *
   * `create: true` makes a missing folder no longer an error: this is how the
   * picker offers "make a new folder and use it" without a separate mkdir
   * endpoint. Only a `not_found` is retried this way — a path that exists but
   * is not a directory, or is not accessible, fails exactly as before.
   */
  async add(requested: string, opts: { create?: boolean } = {}): Promise<string> {
    assertWellFormed(requested);
    const pathMod = pathModuleFor(this.platform);
    let real: string;
    try {
      real = await this.canonicalDirectory(requested);
    } catch (err) {
      if (opts.create && err instanceof WorkspaceError && err.code === 'not_found') {
        const expanded =
          requested.startsWith('~') ? pathMod.join(homedir(), requested.slice(1)) : requested;
        const absolute = pathMod.resolve(
          this.platform === 'win32' ? expanded.replace(/\//g, '\\') : expanded,
        );
        try {
          await fs.mkdir(absolute, { recursive: true });
        } catch (mkdirErr) {
          throw new WorkspaceError(
            `Could not create folder: ${(mkdirErr as Error).message}`,
            'forbidden',
          );
        }
        real = await this.canonicalDirectory(requested);
      } else {
        throw err;
      }
    }
    if (real === pathMod.parse(real).root) {
      throw new WorkspaceError('Refusing to use "/" as a project folder.', 'forbidden');
    }
    if (!this.hasRoot(real)) {
      this.roots = [...this.roots, real].sort();
      this.store?.add(real);
    }
    return real;
  }

  /** Forget a folder. Sessions already running in it are left alone. */
  remove(targetPath: string): boolean {
    const key = canonicalPathKey(targetPath, this.pathOpts);
    const match = this.roots.find((r) => canonicalPathKey(r, this.pathOpts) === key);
    if (!match) return false;
    this.roots = this.roots.filter((r) => canonicalPathKey(r, this.pathOpts) !== key);
    this.store?.remove(match);
    return true;
  }

  /** Resolve and validate a directory without adding it, for the picker. */
  async canonicalDirectory(requested: string): Promise<string> {
    const pathMod = pathModuleFor(this.platform);
    const expanded =
      requested.startsWith('~') ? pathMod.join(homedir(), requested.slice(1)) : requested;
    const absolute = pathMod.resolve(
      this.platform === 'win32' ? expanded.replace(/\//g, '\\') : expanded,
    );
    let real: string;
    try {
      real = this.realpathExisting(absolute);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new WorkspaceError(`Directory does not exist: ${requested}`, 'not_found');
      }
      throw new WorkspaceError('Directory is not accessible.', 'forbidden');
    }
    if (!(await fs.stat(real)).isDirectory()) {
      throw new WorkspaceError('Path is not a directory.', 'not_a_directory');
    }
    return real;
  }

  /**
   * Resolve a browser-supplied directory to a canonical absolute path that is
   * provably inside a configured root.
   *
   * The order matters: we resolve the *whole* path with realpath first and only
   * then test containment. Checking containment on the un-resolved string would
   * let a symlink inside a root point anywhere on the filesystem.
   */
  async resolveWorkspacePath(requested: string): Promise<string> {
    assertWellFormed(requested);

    const pathMod = pathModuleFor(this.platform);
    const absolute = pathMod.resolve(
      this.platform === 'win32' ? requested.replace(/\//g, '\\') : requested,
    );

    let real: string;
    try {
      real = this.realpathExisting(absolute);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new WorkspaceError(`Directory does not exist: ${requested}`, 'not_found');
      }
      if (code === 'EACCES' || code === 'EPERM') {
        // Do not leak whether the path exists.
        throw new WorkspaceError('Directory is not accessible.', 'forbidden');
      }
      if (code === 'ELOOP') {
        throw new WorkspaceError('Too many symbolic links in path.', 'invalid');
      }
      throw new WorkspaceError(`Cannot resolve path: ${requested}`, 'invalid');
    }

    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new WorkspaceError('Path is not a directory.', 'not_a_directory');
    }

    const allowed = this.roots.some((root) => isContained(root, real, this.platform));
    if (!allowed) {
      throw new WorkspaceError(
        'Directory is outside the configured workspace roots.',
        'forbidden',
      );
    }

    return real;
  }

  /**
   * Short, unambiguous label: `~/src/project`.
   *
   * Folders are arbitrary now, so two of them can share a basename. The home
   * directory is abbreviated because that prefix is on almost every path here
   * and carries no information.
   */
  labelFor(canonicalPath: string): string {
    const home = canonicalizePath(homedir(), this.pathOpts);
    if (canonicalPathKey(canonicalPath, this.pathOpts) === canonicalPathKey(home, this.pathOpts)) {
      return '~';
    }
    if (isContained(home, canonicalPath, this.platform)) {
      const rel = pathModuleFor(this.platform)
        .relative(canonicalPathKey(home, this.pathOpts), canonicalPathKey(canonicalPath, this.pathOpts))
        .replace(/\\/g, '/');
      // Keep display casing from `canonicalPath` by slicing `home.length + 1` when prefix matches directly.
      const prefix = `${home}${pathModuleFor(this.platform).sep}`;
      if (canonicalPath.length > prefix.length && canonicalPathKey(canonicalPath.slice(0, home.length), this.pathOpts) === canonicalPathKey(home, this.pathOpts)) {
        return `~/${canonicalPath.slice(prefix.length).replace(/\\/g, '/')}`;
      }
      return `~/${rel}`;
    }
    return canonicalPath;
  }

  /**
   * The folders themselves — no longer their children.
   *
   * Listing every immediate subdirectory turned `venv`, `__pycache__` and
   * `test-reports` into projects, which is not what any of them are. A folder
   * is a project because someone added it.
   */
  async list(): Promise<WorkspaceEntry[]> {
    const entries: WorkspaceEntry[] = [];
    for (const root of this.roots) {
      entries.push({
        path: root,
        name: path.basename(root) || root,
        isRoot: true,
        isGitRepo: await isGitRepo(root),
      });
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Persistence seam, so the registry stays testable without a database. */
export interface WorkspaceStore {
  /** Returns the stored folders, seeding from `seed` the first time only. */
  load(seed: string[]): string[];
  add(path: string): void;
  remove(path: string): void;
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Database-backed folder list.
 *
 * Seeds from configuration exactly once, tracked by a flag rather than by the
 * table being empty: removing your last folder must not resurrect the ones you
 * started with on the next boot.
 */
export function createWorkspaceStore(db: {
  read: (key: string) => string | null;
  write: (key: string, value: string) => void;
  list: () => string[];
  insert: (path: string) => void;
  delete: (path: string) => boolean;
}): WorkspaceStore {
  const SEEDED = 'workspaces_seeded';
  return {
    load(seed) {
      if (db.read(SEEDED) === null) {
        for (const path of seed) db.insert(path);
        db.write(SEEDED, new Date().toISOString());
      }
      return db.list();
    },
    add: (path) => db.insert(path),
    remove: (path) => void db.delete(path),
  };
}
