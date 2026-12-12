import fs from 'node:fs';
import path from 'node:path';
import { NOTE_ANNOTATIONS_DIR, VAULT_CONFIG_DIR, type VaultWatcherStatus } from '@pocketagent/protocol';

export const DEFAULT_WATCH_DEBOUNCE_MS = 200;
export const DEFAULT_WATCH_MAX_WAIT_MS = 750;
export const DEFAULT_DEGRADED_RESCAN_INTERVAL_MS = 15_000;
export const DEFAULT_BACKSTOP_SWEEP_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_WATCH_DEPTH = 16;
export const DEFAULT_NOTES_MAX_WATCH_DEPTH = 32;
export const DEFAULT_MAX_WATCHED_DIRS_PER_WORKSPACE = 5_000;
const MAX_HINTED_PATHS = 500;

export type WorkspacePathIgnoreMatcher = (relPosix: string, isDir: boolean) => boolean;

export interface WorkspaceWatchPolicy {
  /** Skip hidden dot-files/dot-directories (aligns with Notes vault walk rules). */
  skipHidden?: boolean;
  /** Maximum directory nesting depth watched for this workspace (aligns with walk maxDepth). */
  maxWatchDepth?: number;
  /** Factory returning a path ignore predicate (e.g. `.gitignore` rules) for `rootReal`. */
  loadPathIgnoreMatcher?: (rootReal: string) => WorkspacePathIgnoreMatcher;
  /** PA-203: Explicitly watch `.pocketagent-notes/vault.json` despite dot-directory skipping. */
  watchVaultConfig?: boolean;
  /** PA-281: Explicitly watch `.annotations/` despite dot-directory skipping in Notes vaults. */
  watchAnnotations?: boolean;
}

export type WatchFn = (
  filename: fs.PathLike,
  options: { recursive?: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => fs.FSWatcher;

export interface WorkspaceWatcherManagerOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  degradedRescanIntervalMs?: number;
  backstopSweepIntervalMs?: number;
  /** Maximum directory nesting depth watched in `per_dir` mode before degrading visibly (default 16). */
  maxWatchDepth?: number;
  /** Maximum watched directories per workspace in `per_dir` mode before degrading visibly (default 5_000). */
  maxWatchedDirs?: number;
  /**
   * Force per-directory non-recursive watching (default `true` on Linux).
   * Why: on Linux, `fs.watch(root, { recursive: true })` walks every directory
   * including `.git/objects/00..ff` (256+ watches per vault) and `.worktrees/`.
   * Watching non-ignored directories individually keeps inotify usage small and
   * prevents `.git/` churn from waking the watcher.
   */
  forcePerDirWatch?: boolean;
  /** Injectable `fs.watch` implementation for deterministic error/ENOSPC tests. */
  watchFn?: WatchFn;
  isIgnoredName: (name: string) => boolean;
  onBatch: (workspaceId: string, hintedPaths: Set<string> | null) => void;
  /** PA-203: Fired (debounced) when `.pocketagent-notes/vault.json` may have changed. */
  onVaultConfigChange?: (workspaceId: string) => void;
  /** PA-281: Fired (debounced) when files under `.annotations/` may have changed. */
  onAnnotationsChange?: (workspaceId: string, relPaths: Set<string> | null) => void;
  onStatusChange?: (workspaceId: string, status: VaultWatcherStatus) => void;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

interface WatchedWorkspaceEntry {
  workspaceId: string;
  rootPath: string;
  mode: 'recursive' | 'per_dir' | 'polling';
  skipHidden: boolean;
  watchVaultConfig: boolean;
  watchAnnotations: boolean;
  /** Per-workspace configured depth limit (before any manager-wide test override). */
  configuredMaxWatchDepth?: number;
  /** Effective max nesting depth for this workspace. */
  maxWatchDepth: number;
  loadPathIgnoreMatcher?: (rootReal: string) => WorkspacePathIgnoreMatcher;
  isIgnoredPath: WorkspacePathIgnoreMatcher;
  /** Map of canonical absDir -> FSWatcher (single root entry in recursive mode; 1 per dir in per_dir mode). */
  dirWatchers: Map<string, fs.FSWatcher>;
  /** PA-203: Dedicated non-recursive watcher on `<root>/.pocketagent-notes` in `per_dir` mode. */
  vaultConfigWatcher: fs.FSWatcher | null;
  vaultConfigDebounceTimer: ReturnType<typeof setTimeout> | null;
  /** PA-281: Dedicated non-recursive watchers on `<root>/.annotations/**` in `per_dir` mode. */
  annotationsWatchers: Map<string, fs.FSWatcher>;
  annotationsDebounceTimer: ReturnType<typeof setTimeout> | null;
  annotationsHintedPaths: Set<string>;
  annotationsHintedOverflow: boolean;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  hintedPaths: Set<string>;
  hintedOverflow: boolean;
  status: VaultWatcherStatus;
}

function formatSeconds(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  return `${secs}s`;
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return 'WATCH_ERROR';
}

function formatDegradedMessage(
  err: unknown,
  errorCode: string,
  rescanIntervalMs: number,
  limits: { maxWatchDepth: number; maxWatchedDirs: number },
): string {
  const every = formatSeconds(rescanIntervalMs);
  if (errorCode === 'ENOSPC') {
    return (
      `File watcher hit the Linux inotify watch limit (ENOSPC). ` +
      `Increase fs.inotify.max_user_watches or rely on periodic rescans (every ${every}).`
    );
  }
  if (errorCode === 'EMFILE' || errorCode === 'ENFILE') {
    return (
      `File watcher hit the open descriptor / inotify instance limit (${errorCode}). ` +
      `Falling back to periodic rescans (every ${every}).`
    );
  }
  if (errorCode === 'WATCH_DEPTH_LIMIT') {
    return (
      `Live file watcher disabled: folder nesting exceeds ${limits.maxWatchDepth} levels (${errorCode}). ` +
      `Falling back to periodic rescans (every ${every}).`
    );
  }
  if (errorCode === 'WATCH_DIR_LIMIT') {
    return (
      `Live file watcher disabled: folder count exceeds ${limits.maxWatchedDirs} directories (${errorCode}). ` +
      `Falling back to periodic rescans (every ${every}).`
    );
  }
  const detail = err instanceof Error && err.message ? err.message : errorCode;
  return `Live file watcher unavailable (${detail}). Falling back to periodic rescans (every ${every}).`;
}

function defaultWatchFn(
  filename: fs.PathLike,
  options: { recursive?: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
): fs.FSWatcher {
  return fs.watch(filename, options, listener);
}

/**
 * PA-189 (Notes 2): Per-workspace recursive watcher with ignore filtering,
 * trailing debounce + bounded max-wait batching, and explicit degradation to
 * periodic polling rescans on Linux `ENOSPC` / `EMFILE` / watcher errors.
 */
export class WorkspaceWatcherManager {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly degradedRescanIntervalMs: number;
  private readonly backstopSweepIntervalMs: number;
  private readonly maxWatchDepthOverride: number | undefined;
  private readonly maxWatchedDirs: number;
  private readonly usePerDirWatch: boolean;
  private readonly watchFn: WatchFn;
  private readonly isIgnoredName: (name: string) => boolean;
  private readonly onBatch: (workspaceId: string, hintedPaths: Set<string> | null) => void;
  private readonly onVaultConfigChange?: (workspaceId: string) => void;
  private readonly onAnnotationsChange?: (workspaceId: string, relPaths: Set<string> | null) => void;
  private readonly onStatusChange?: (workspaceId: string, status: VaultWatcherStatus) => void;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };

  private readonly entries = new Map<string, WatchedWorkspaceEntry>();
  private readonly lastScanAtByWorkspace = new Map<string, number>();
  private closed = false;

  constructor(opts: WorkspaceWatcherManagerOptions) {
    this.debounceMs = Math.max(10, opts.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(this.debounceMs, opts.maxWaitMs ?? DEFAULT_WATCH_MAX_WAIT_MS);
    this.degradedRescanIntervalMs = Math.max(
      100,
      opts.degradedRescanIntervalMs ?? DEFAULT_DEGRADED_RESCAN_INTERVAL_MS,
    );
    this.backstopSweepIntervalMs = Math.max(
      1_000,
      opts.backstopSweepIntervalMs ?? DEFAULT_BACKSTOP_SWEEP_INTERVAL_MS,
    );
    this.maxWatchDepthOverride =
      opts.maxWatchDepth !== undefined ? Math.max(1, opts.maxWatchDepth) : undefined;
    this.maxWatchedDirs = Math.max(1, opts.maxWatchedDirs ?? DEFAULT_MAX_WATCHED_DIRS_PER_WORKSPACE);
    this.usePerDirWatch = opts.forcePerDirWatch ?? process.platform === 'linux';
    this.watchFn = opts.watchFn ?? defaultWatchFn;
    this.isIgnoredName = opts.isIgnoredName;
    this.onBatch = opts.onBatch;
    this.onVaultConfigChange = opts.onVaultConfigChange;
    this.onAnnotationsChange = opts.onAnnotationsChange;
    this.onStatusChange = opts.onStatusChange;
    this.logger = opts.logger;
  }

  start(workspaceId: string, workspacePath: string, policy?: WorkspaceWatchPolicy): VaultWatcherStatus {
    this.stop(workspaceId);
    if (this.closed) {
      return this.stoppedStatus(workspaceId);
    }

    let rootReal = path.resolve(workspacePath);
    try {
      rootReal = fs.realpathSync(rootReal);
    } catch {
      // Fall through; watchFn will report ENOENT and degrade cleanly.
    }

    const mode: 'recursive' | 'per_dir' = this.usePerDirWatch ? 'per_dir' : 'recursive';
    const loadPathIgnoreMatcher = policy?.loadPathIgnoreMatcher;
    const effectiveMaxWatchDepth =
      this.maxWatchDepthOverride ?? Math.max(1, policy?.maxWatchDepth ?? DEFAULT_MAX_WATCH_DEPTH);
    const entry: WatchedWorkspaceEntry = {
      workspaceId,
      rootPath: rootReal,
      mode,
      skipHidden: policy?.skipHidden ?? false,
      watchVaultConfig: policy?.watchVaultConfig ?? false,
      watchAnnotations: policy?.watchAnnotations ?? false,
      configuredMaxWatchDepth: policy?.maxWatchDepth,
      maxWatchDepth: effectiveMaxWatchDepth,
      loadPathIgnoreMatcher,
      isIgnoredPath: loadPathIgnoreMatcher ? loadPathIgnoreMatcher(rootReal) : () => false,
      dirWatchers: new Map(),
      vaultConfigWatcher: null,
      vaultConfigDebounceTimer: null,
      annotationsWatchers: new Map(),
      annotationsDebounceTimer: null,
      annotationsHintedPaths: new Set(),
      annotationsHintedOverflow: false,
      debounceTimer: null,
      maxWaitTimer: null,
      pollTimer: null,
      hintedPaths: new Set(),
      hintedOverflow: false,
      status: {
        state: 'watching',
        mode,
        watchedDirs: 0,
        rescanIntervalMs: this.backstopSweepIntervalMs,
        errorCode: null,
        message: null,
        lastScanAt: this.lastScanAtByWorkspace.get(workspaceId) ?? null,
        degradedSince: null,
      },
    };
    this.entries.set(workspaceId, entry);

    if (mode === 'per_dir') {
      this.attachPerDirTree(entry, rootReal, '', 0);
      this.attachVaultConfigWatcherIfPresent(entry);
      this.attachAnnotationsTreeIfPresent(entry);
    } else {
      this.attachRecursiveRoot(entry);
    }

    // Re-read status in case attach transitioned the entry to degraded.
    const finalStatus = { ...entry.status };
    if (finalStatus.state === 'watching') {
      this.onStatusChange?.(workspaceId, finalStatus);
    }
    return finalStatus;
  }

  /**
   * Re-synchronizes watched subdirectories in `per_dir` mode (called after a
   * reconcile scan so directories created mid-burst are guaranteed to be watched
   * and removed or newly gitignored directories have their handles closed).
   */
  syncDirectories(workspaceId: string): void {
    if (this.closed) return;
    const entry = this.entries.get(workspaceId);
    if (!entry || entry.status.state !== 'watching' || entry.mode !== 'per_dir') return;

    if (entry.loadPathIgnoreMatcher) {
      entry.isIgnoredPath = entry.loadPathIgnoreMatcher(entry.rootPath);
    }

    // Close handles for directories that no longer exist on disk or became ignored (e.g. `.gitignore` edit).
    let changed = false;
    for (const [dirAbs, watcher] of [...entry.dirWatchers.entries()]) {
      if (dirAbs === entry.rootPath) continue;
      const relPosix = path.relative(entry.rootPath, dirAbs).split(path.sep).join('/');
      if (!fs.existsSync(dirAbs) || this.isIgnoredRelPath(entry, relPosix, true)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.dirWatchers.delete(dirAbs);
        changed = true;
      }
    }

    const beforeCount = entry.dirWatchers.size;
    this.attachPerDirTree(entry, entry.rootPath, '', 0);
    this.attachVaultConfigWatcherIfPresent(entry);
    this.attachAnnotationsTreeIfPresent(entry);
    if (entry.status.state === 'watching' && (changed || entry.dirWatchers.size !== beforeCount)) {
      entry.status = {
        ...entry.status,
        watchedDirs: entry.dirWatchers.size,
      };
    }
  }

  /** PA-203: Ensures `.pocketagent-notes/` is watched in `per_dir` mode once created. */
  syncVaultConfigWatcher(workspaceId: string): void {
    if (this.closed) return;
    const entry = this.entries.get(workspaceId);
    if (!entry || entry.status.state !== 'watching' || entry.mode !== 'per_dir') return;
    this.attachVaultConfigWatcherIfPresent(entry);
  }

  /** PA-281: Ensures `.annotations/` and its subfolders are watched in `per_dir` mode once created. */
  syncAnnotationsWatcher(workspaceId: string): void {
    if (this.closed) return;
    const entry = this.entries.get(workspaceId);
    if (!entry || entry.status.state !== 'watching' || entry.mode !== 'per_dir') return;
    this.attachAnnotationsTreeIfPresent(entry);
  }

  /** Re-attempts live watching for a workspace (e.g. after a degraded period). */
  retry(workspaceId: string, workspacePath: string, policy?: WorkspaceWatchPolicy): VaultWatcherStatus {
    const prev = this.entries.get(workspaceId);
    const effectivePolicy: WorkspaceWatchPolicy | undefined =
      policy ??
      (prev
        ? {
            skipHidden: prev.skipHidden,
            watchVaultConfig: prev.watchVaultConfig,
            watchAnnotations: prev.watchAnnotations,
            maxWatchDepth: prev.configuredMaxWatchDepth,
            loadPathIgnoreMatcher: prev.loadPathIgnoreMatcher,
          }
        : undefined);
    return this.start(workspaceId, workspacePath, effectivePolicy);
  }

  markScanCompleted(workspaceId: string, now = Date.now()): void {
    this.lastScanAtByWorkspace.set(workspaceId, now);
    const entry = this.entries.get(workspaceId);
    if (entry) {
      entry.status = { ...entry.status, lastScanAt: now };
    }
  }

  getStatus(workspaceId: string): VaultWatcherStatus {
    const entry = this.entries.get(workspaceId);
    if (!entry) return this.stoppedStatus(workspaceId);
    return { ...entry.status };
  }

  stop(workspaceId: string): void {
    const entry = this.entries.get(workspaceId);
    if (!entry) return;
    this.clearEntryTimers(entry);
    this.closeEntryWatchers(entry);
    this.entries.delete(workspaceId);
  }

  close(): void {
    this.closed = true;
    for (const workspaceId of [...this.entries.keys()]) {
      this.stop(workspaceId);
    }
  }

  private stoppedStatus(workspaceId: string): VaultWatcherStatus {
    return {
      state: 'stopped',
      mode: 'polling',
      watchedDirs: 0,
      rescanIntervalMs: this.backstopSweepIntervalMs,
      errorCode: null,
      message: null,
      lastScanAt: this.lastScanAtByWorkspace.get(workspaceId) ?? null,
      degradedSince: null,
    };
  }

  private isIgnoredSegmentPath(entry: WatchedWorkspaceEntry, relPosix: string): boolean {
    if (!relPosix) return false;
    const parts = relPosix.split('/');
    return parts.some(
      (p) => p.length > 0 && (this.isIgnoredName(p) || (entry.skipHidden && p.startsWith('.'))),
    );
  }

  private isIgnoredRelPath(entry: WatchedWorkspaceEntry, relPosix: string, isDir: boolean): boolean {
    if (!relPosix) return false;
    if (this.isIgnoredSegmentPath(entry, relPosix)) return true;
    return entry.isIgnoredPath(relPosix, isDir);
  }

  private attachRecursiveRoot(entry: WatchedWorkspaceEntry): void {
    try {
      const watcher = this.watchFn(entry.rootPath, { recursive: true }, (_eventType, rawName) => {
        if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
        if (entry.status.state !== 'watching') return;
        const relPosix = rawName ? String(rawName).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
        if (relPosix === '.gitignore' && entry.loadPathIgnoreMatcher) {
          entry.isIgnoredPath = entry.loadPathIgnoreMatcher(entry.rootPath);
          this.recordHintAndSchedule(entry, null);
          return;
        }
        if (
          entry.watchVaultConfig &&
          (relPosix === VAULT_CONFIG_DIR || relPosix.startsWith(`${VAULT_CONFIG_DIR}/`))
        ) {
          this.scheduleVaultConfigChange(entry);
          return;
        }
        if (
          entry.watchAnnotations &&
          (relPosix === NOTE_ANNOTATIONS_DIR || relPosix.startsWith(`${NOTE_ANNOTATIONS_DIR}/`))
        ) {
          this.scheduleAnnotationsChange(entry, relPosix === NOTE_ANNOTATIONS_DIR ? null : relPosix);
          return;
        }
        if (relPosix && this.isIgnoredSegmentPath(entry, relPosix)) return;
        if (relPosix) {
          let isDir = false;
          try {
            const stat = fs.lstatSync(path.join(entry.rootPath, ...relPosix.split('/')));
            if (stat.isSymbolicLink()) return;
            isDir = stat.isDirectory();
          } catch {
            // Deleted path — evaluate file-level gitignore rules below.
          }
          if (entry.isIgnoredPath(relPosix, isDir)) return;
        }
        this.recordHintAndSchedule(entry, relPosix || null);
      });
      watcher.on('error', (err) => {
        if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
        this.degrade(entry, err);
      });
      entry.dirWatchers.set(entry.rootPath, watcher);
      entry.status = {
        ...entry.status,
        watchedDirs: 1,
      };
    } catch (err) {
      this.degrade(entry, err);
    }
  }

  private attachPerDirTree(
    entry: WatchedWorkspaceEntry,
    dirAbs: string,
    relPrefix: string,
    depth: number,
  ): void {
    if (this.closed || entry.status.state !== 'watching') return;
    if (depth > entry.maxWatchDepth) {
      this.degrade(
        entry,
        Object.assign(
          new Error(`Folder nesting exceeds ${entry.maxWatchDepth} levels (${relPrefix || dirAbs})`),
          { code: 'WATCH_DEPTH_LIMIT' },
        ),
      );
      return;
    }

    if (!entry.dirWatchers.has(dirAbs)) {
      if (entry.dirWatchers.size >= this.maxWatchedDirs) {
        this.degrade(
          entry,
          Object.assign(
            new Error(`Watched folder count exceeds ${this.maxWatchedDirs} directories`),
            { code: 'WATCH_DIR_LIMIT' },
          ),
        );
        return;
      }
      if (!this.attachSingleDir(entry, dirAbs, relPrefix)) {
        return;
      }
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const d of dirents) {
      if (entry.status.state !== 'watching') return;
      if (this.isIgnoredName(d.name)) continue;
      if (entry.skipHidden && d.name.startsWith('.')) continue;
      if (d.isSymbolicLink()) continue;
      if (!d.isDirectory()) continue;
      const childRel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (entry.isIgnoredPath(childRel, true)) continue;
      const childAbs = path.join(dirAbs, d.name);
      try {
        const stat = fs.lstatSync(childAbs);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      } catch {
        continue;
      }
      this.attachPerDirTree(entry, childAbs, childRel, depth + 1);
    }
  }

  private attachSingleDir(entry: WatchedWorkspaceEntry, dirAbs: string, relPrefix: string): boolean {
    try {
      const watcher = this.watchFn(dirAbs, { recursive: false }, (_eventType, rawName) => {
        if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
        if (entry.status.state !== 'watching') return;

        const name = rawName ? String(rawName).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
        const fullRel = name ? (relPrefix ? `${relPrefix}/${name}` : name) : relPrefix;

        // If root `.gitignore` changed, refresh the path ignore matcher and reconcile
        // so newly ignored/unignored folders update watches and index state.
        if (fullRel === '.gitignore' && entry.loadPathIgnoreMatcher) {
          entry.isIgnoredPath = entry.loadPathIgnoreMatcher(entry.rootPath);
          this.recordHintAndSchedule(entry, null);
          return;
        }
        // PA-203: `.pocketagent-notes` is skipped by normal tree watching, so
        // intercept root-level creation/removal here to keep vault.json watched.
        if (entry.watchVaultConfig && dirAbs === entry.rootPath && name === VAULT_CONFIG_DIR) {
          this.attachVaultConfigWatcherIfPresent(entry);
          this.scheduleVaultConfigChange(entry);
          return;
        }
        // PA-281: `.annotations` is skipped by normal tree watching, so intercept
        // root-level creation/removal here to keep annotation sidecars watched.
        if (entry.watchAnnotations && dirAbs === entry.rootPath && name === NOTE_ANNOTATIONS_DIR) {
          this.attachAnnotationsTreeIfPresent(entry);
          this.scheduleAnnotationsChange(entry, null);
          return;
        }

        if (name && this.isIgnoredSegmentPath(entry, name)) return;
        if (fullRel && this.isIgnoredSegmentPath(entry, fullRel)) return;

        // Inspect disk to distinguish files vs directories (needed both to watch new
        // subdirs and to evaluate dir-only `.gitignore` rules accurately).
        if (name) {
          const childAbs = path.join(dirAbs, name);
          let existed = false;
          let isDir = false;
          try {
            const stat = fs.lstatSync(childAbs);
            existed = true;
            if (stat.isSymbolicLink()) return;
            isDir = stat.isDirectory();
          } catch {
            // File or directory was removed; close any stale handle for that subtree.
            this.pruneRemovedDirHandles(entry, childAbs);
          }

          if (fullRel && entry.isIgnoredPath(fullRel, isDir)) {
            return;
          }

          if (existed && isDir && !entry.dirWatchers.has(childAbs)) {
            const depth = fullRel ? fullRel.split('/').length : 1;
            this.attachPerDirTree(entry, childAbs, fullRel, depth);
            if (entry.status.state === 'watching') {
              entry.status = { ...entry.status, watchedDirs: entry.dirWatchers.size };
            }
          }
        }

        this.recordHintAndSchedule(entry, fullRel || null);
      });

      watcher.on('error', (err) => {
        if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
        if (entry.status.state !== 'watching') return;

        // Deleting a watched subdirectory can emit an error on that child handle
        // before its parent watch notifies. Treat a vanished non-root directory as
        // a normal directory removal rather than degrading the whole vault.
        if (dirAbs !== entry.rootPath && !fs.existsSync(dirAbs)) {
          this.pruneRemovedDirHandles(entry, dirAbs);
          this.recordHintAndSchedule(entry, relPrefix || null);
          return;
        }
        this.degrade(entry, err);
      });

      entry.dirWatchers.set(dirAbs, watcher);
      entry.status = {
        ...entry.status,
        watchedDirs: entry.dirWatchers.size,
      };
      return true;
    } catch (err) {
      // If a transient subdirectory vanished while walking, ignore unless it is root.
      if (dirAbs !== entry.rootPath && !fs.existsSync(dirAbs)) {
        return false;
      }
      this.degrade(entry, err);
      return false;
    }
  }

  private pruneRemovedDirHandles(entry: WatchedWorkspaceEntry, removedAbs: string): void {
    const prefix = `${removedAbs}${path.sep}`;
    let removed = false;
    for (const [watchedDir, watcher] of [...entry.dirWatchers.entries()]) {
      if (watchedDir === removedAbs || watchedDir.startsWith(prefix)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.dirWatchers.delete(watchedDir);
        removed = true;
      }
    }
    if (removed && entry.status.state === 'watching') {
      entry.status = { ...entry.status, watchedDirs: entry.dirWatchers.size };
    }
  }

  private recordHintAndSchedule(entry: WatchedWorkspaceEntry, relPath: string | null): void {
    if (!relPath) {
      entry.hintedOverflow = true;
    } else if (!entry.hintedOverflow) {
      if (entry.hintedPaths.size >= MAX_HINTED_PATHS) {
        entry.hintedOverflow = true;
        entry.hintedPaths.clear();
      } else {
        entry.hintedPaths.add(relPath);
      }
    }

    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
    }
    entry.debounceTimer = setTimeout(() => {
      this.flushBatch(entry);
    }, this.debounceMs);
    entry.debounceTimer.unref();

    if (!entry.maxWaitTimer) {
      entry.maxWaitTimer = setTimeout(() => {
        this.flushBatch(entry);
      }, this.maxWaitMs);
      entry.maxWaitTimer.unref();
    }
  }

  private flushBatch(entry: WatchedWorkspaceEntry): void {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
    if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;

    const hinted = entry.hintedOverflow || entry.hintedPaths.size === 0 ? null : new Set(entry.hintedPaths);
    entry.hintedPaths.clear();
    entry.hintedOverflow = false;
    this.onBatch(entry.workspaceId, hinted);
  }

  private degrade(entry: WatchedWorkspaceEntry, err: unknown): void {
    if (entry.status.state === 'degraded') return;
    this.clearEntryTimers(entry);
    this.closeEntryWatchers(entry);

    const errorCode = extractErrorCode(err);
    const message = formatDegradedMessage(err, errorCode, this.degradedRescanIntervalMs, {
      maxWatchDepth: entry.maxWatchDepth,
      maxWatchedDirs: this.maxWatchedDirs,
    });
    const now = Date.now();
    entry.mode = 'polling';
    entry.status = {
      state: 'degraded',
      mode: 'polling',
      watchedDirs: 0,
      rescanIntervalMs: this.degradedRescanIntervalMs,
      errorCode,
      message,
      lastScanAt: entry.status.lastScanAt,
      degradedSince: now,
    };

    this.logger?.warn(
      { workspaceId: entry.workspaceId, rootPath: entry.rootPath, errorCode, rescanIntervalMs: this.degradedRescanIntervalMs },
      message,
    );

    entry.pollTimer = setInterval(() => {
      if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
      this.onBatch(entry.workspaceId, null);
    }, this.degradedRescanIntervalMs);
    entry.pollTimer.unref();

    this.onStatusChange?.(entry.workspaceId, { ...entry.status });
  }

  private attachVaultConfigWatcherIfPresent(entry: WatchedWorkspaceEntry): void {
    if (!entry.watchVaultConfig || this.closed || entry.status.state !== 'watching') return;
    const cfgDirAbs = path.join(entry.rootPath, VAULT_CONFIG_DIR);
    let isRealDir = false;
    try {
      const st = fs.lstatSync(cfgDirAbs);
      isRealDir = !st.isSymbolicLink() && st.isDirectory();
    } catch {
      isRealDir = false;
    }

    if (!isRealDir) {
      if (entry.vaultConfigWatcher) {
        try {
          entry.vaultConfigWatcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.vaultConfigWatcher = null;
      }
      return;
    }

    if (entry.vaultConfigWatcher) return;
    try {
      const watcher = this.watchFn(cfgDirAbs, { recursive: false }, () => {
        if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
        this.scheduleVaultConfigChange(entry);
      });
      watcher.on('error', () => {
        if (entry.vaultConfigWatcher === watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
          entry.vaultConfigWatcher = null;
          this.scheduleVaultConfigChange(entry);
        }
      });
      entry.vaultConfigWatcher = watcher;
    } catch {
      // Non-fatal: periodic scans / rescan will still check vault.json.
    }
  }

  private scheduleVaultConfigChange(entry: WatchedWorkspaceEntry): void {
    if (!this.onVaultConfigChange || this.closed) return;
    if (entry.vaultConfigDebounceTimer) {
      clearTimeout(entry.vaultConfigDebounceTimer);
    }
    entry.vaultConfigDebounceTimer = setTimeout(() => {
      entry.vaultConfigDebounceTimer = null;
      if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
      this.onVaultConfigChange?.(entry.workspaceId);
    }, this.debounceMs);
    entry.vaultConfigDebounceTimer.unref();
  }

  private closeAllAnnotationsWatchers(entry: WatchedWorkspaceEntry): void {
    for (const watcher of entry.annotationsWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    entry.annotationsWatchers.clear();
  }

  private pruneRemovedAnnotationDirHandles(entry: WatchedWorkspaceEntry, removedAbs: string): void {
    const prefix = `${removedAbs}${path.sep}`;
    for (const [watchedDir, watcher] of [...entry.annotationsWatchers.entries()]) {
      if (watchedDir === removedAbs || watchedDir.startsWith(prefix)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.annotationsWatchers.delete(watchedDir);
      }
    }
  }

  private attachAnnotationsTreeIfPresent(entry: WatchedWorkspaceEntry): void {
    if (!entry.watchAnnotations || this.closed || entry.status.state !== 'watching') return;
    const annRootAbs = path.join(entry.rootPath, NOTE_ANNOTATIONS_DIR);
    let isRealDir = false;
    try {
      const st = fs.lstatSync(annRootAbs);
      isRealDir = !st.isSymbolicLink() && st.isDirectory();
    } catch {
      isRealDir = false;
    }

    if (!isRealDir) {
      this.closeAllAnnotationsWatchers(entry);
      return;
    }

    // Close handles for subdirectories that no longer exist on disk.
    for (const [dirAbs, watcher] of [...entry.annotationsWatchers.entries()]) {
      if (!fs.existsSync(dirAbs)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.annotationsWatchers.delete(dirAbs);
      }
    }

    this.attachAnnotationsSubtree(entry, annRootAbs, NOTE_ANNOTATIONS_DIR, 1);
  }

  private attachAnnotationsSubtree(
    entry: WatchedWorkspaceEntry,
    dirAbs: string,
    relPrefix: string,
    depth: number,
  ): void {
    if (this.closed || entry.status.state !== 'watching') return;
    if (depth > entry.maxWatchDepth) return;

    if (!entry.annotationsWatchers.has(dirAbs)) {
      if (entry.dirWatchers.size + entry.annotationsWatchers.size >= this.maxWatchedDirs) {
        return;
      }
      try {
        const watcher = this.watchFn(dirAbs, { recursive: false }, (_eventType, rawName) => {
          if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
          if (entry.status.state !== 'watching') return;

          const name = rawName ? String(rawName).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
          const fullRel = name ? `${relPrefix}/${name}` : null;

          if (name) {
            const childAbs = path.join(dirAbs, name);
            try {
              const st = fs.lstatSync(childAbs);
              if (!st.isSymbolicLink() && st.isDirectory()) {
                const childDepth = fullRel ? fullRel.split('/').length : depth + 1;
                this.attachAnnotationsSubtree(entry, childAbs, fullRel!, childDepth);
                // New subtree may already contain files created before the watch attached.
                this.scheduleAnnotationsChange(entry, null);
                return;
              }
            } catch {
              this.pruneRemovedAnnotationDirHandles(entry, childAbs);
            }
          }

          this.scheduleAnnotationsChange(entry, fullRel);
        });
        watcher.on('error', () => {
          if (entry.annotationsWatchers.get(dirAbs) === watcher) {
            try {
              watcher.close();
            } catch {
              // ignore
            }
            entry.annotationsWatchers.delete(dirAbs);
            this.scheduleAnnotationsChange(entry, null);
          }
        });
        entry.annotationsWatchers.set(dirAbs, watcher);
      } catch {
        // Non-fatal: periodic scans / rescan will still pick up sidecar changes.
        return;
      }
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const d of dirents) {
      if (this.isIgnoredName(d.name)) continue;
      if (d.isSymbolicLink() || !d.isDirectory()) continue;
      const childAbs = path.join(dirAbs, d.name);
      try {
        const st = fs.lstatSync(childAbs);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      this.attachAnnotationsSubtree(entry, childAbs, `${relPrefix}/${d.name}`, depth + 1);
    }
  }

  private scheduleAnnotationsChange(entry: WatchedWorkspaceEntry, relPath: string | null): void {
    if (!this.onAnnotationsChange || this.closed) return;
    if (!relPath) {
      entry.annotationsHintedOverflow = true;
    } else if (!entry.annotationsHintedOverflow) {
      if (entry.annotationsHintedPaths.size >= MAX_HINTED_PATHS) {
        entry.annotationsHintedOverflow = true;
        entry.annotationsHintedPaths.clear();
      } else {
        entry.annotationsHintedPaths.add(relPath);
      }
    }
    if (entry.annotationsDebounceTimer) {
      clearTimeout(entry.annotationsDebounceTimer);
    }
    entry.annotationsDebounceTimer = setTimeout(() => {
      entry.annotationsDebounceTimer = null;
      if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
      const hinted =
        entry.annotationsHintedOverflow || entry.annotationsHintedPaths.size === 0
          ? null
          : new Set(entry.annotationsHintedPaths);
      entry.annotationsHintedPaths.clear();
      entry.annotationsHintedOverflow = false;
      this.onAnnotationsChange?.(entry.workspaceId, hinted);
    }, this.debounceMs);
    entry.annotationsDebounceTimer.unref();
  }

  private clearEntryTimers(entry: WatchedWorkspaceEntry): void {
    if (entry.vaultConfigDebounceTimer) {
      clearTimeout(entry.vaultConfigDebounceTimer);
      entry.vaultConfigDebounceTimer = null;
    }
    if (entry.annotationsDebounceTimer) {
      clearTimeout(entry.annotationsDebounceTimer);
      entry.annotationsDebounceTimer = null;
    }
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
  }

  private closeEntryWatchers(entry: WatchedWorkspaceEntry): void {
    if (entry.vaultConfigWatcher) {
      try {
        entry.vaultConfigWatcher.close();
      } catch {
        // Ignore close errors.
      }
      entry.vaultConfigWatcher = null;
    }
    this.closeAllAnnotationsWatchers(entry);
    for (const watcher of entry.dirWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    entry.dirWatchers.clear();
  }
}
