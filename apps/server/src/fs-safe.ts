/**
 * PA-271: Cross-platform no-follow file opening (`openNoFollow` / `openNoFollowAsync`).
 *
 * On POSIX (`linux`, `darwin`), `fs.constants.O_NOFOLLOW` is kernel-enforced in
 * a single `open(2)` syscall. On Windows (`win32`), `fs.constants.O_NOFOLLOW` is
 * `undefined`, so `flags | fs.constants.O_NOFOLLOW` silently evaluates to `flags`
 * and follows symlinks and NTFS junctions without error.
 *
 * On `win32`, this helper enforces no-follow semantics via:
 *   1. `lstat` (refusing symlinks AND NTFS junctions — Node/libuv opens reparse
 *      points with `FILE_FLAG_OPEN_REPARSE_POINT` and sets `S_IFLNK` for both
 *      `IO_REPARSE_TAG_SYMLINK` and `IO_REPARSE_TAG_MOUNT_POINT`, so
 *      `stat.isSymbolicLink()` catches both).
 *   2. `open` (deferring `O_TRUNC` until after identity verification so a link
 *      swapped into place in the TOCTOU window can never truncate an outside target).
 *   3. `fstat` on the opened descriptor, comparing 64-bit `ino` and `dev` with
 *      the `lstat` result and closing + throwing `ELOOP` on any mismatch.
 *
 * Kept to erasable TypeScript with zero repo imports so sandboxed child workers
 * (e.g. `sheets/sheet-worker.ts`) can load it directly under Node's built-in
 * type stripping in dev/tests as well as compiled `.js` in `dist/`.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';

export interface StatLike {
  isSymbolicLink(): boolean;
  ino: number | bigint;
  dev: number | bigint;
}

export interface FsNoFollowConstants {
  O_NOFOLLOW?: number;
  O_CREAT: number;
  O_EXCL: number;
  O_TRUNC: number;
}

export interface FsSyncLike {
  constants?: Partial<FsNoFollowConstants>;
  lstatSync(path: fs.PathLike, options?: { bigint?: boolean }): StatLike;
  openSync(path: fs.PathLike, flags: number, mode?: fs.Mode): number;
  fstatSync(fd: number, options?: { bigint?: boolean }): StatLike;
  ftruncateSync(fd: number, len?: number): void;
  closeSync(fd: number): void;
}

export interface FileHandleLike {
  stat(options?: { bigint?: boolean }): Promise<StatLike>;
  truncate(len?: number): Promise<void>;
  close(): Promise<void>;
}

export interface FsAsyncLike<H extends FileHandleLike = fsp.FileHandle> {
  lstat(path: fs.PathLike, options?: { bigint?: boolean }): Promise<StatLike>;
  open(path: fs.PathLike, flags: number, mode?: fs.Mode): Promise<H>;
}

export interface OpenNoFollowOptions {
  platform?: NodeJS.Platform;
  fs?: FsSyncLike;
}

export interface OpenNoFollowAsyncOptions<H extends FileHandleLike = fsp.FileHandle> {
  platform?: NodeJS.Platform;
  fs?: FsAsyncLike<H>;
  constants?: Partial<FsNoFollowConstants>;
}

function makeEloopError(targetPath: string, reason: string): NodeJS.ErrnoException {
  const err = new Error(
    `ELOOP: too many symbolic links encountered, open '${targetPath}' (${reason})`,
  ) as NodeJS.ErrnoException;
  err.code = 'ELOOP';
  err.errno = -40;
  err.syscall = 'open';
  err.path = targetPath;
  return err;
}

function makeEexistError(targetPath: string): NodeJS.ErrnoException {
  const err = new Error(`EEXIST: file already exists, open '${targetPath}'`) as NodeJS.ErrnoException;
  err.code = 'EEXIST';
  err.errno = -17;
  err.syscall = 'open';
  err.path = targetPath;
  return err;
}

function sameFileIdentity(before: StatLike, after: StatLike): boolean {
  if (
    before.ino === undefined ||
    after.ino === undefined ||
    before.dev === undefined ||
    after.dev === undefined
  ) {
    return false;
  }
  if (typeof before.ino === 'number' && !Number.isFinite(before.ino)) return false;
  if (typeof after.ino === 'number' && !Number.isFinite(after.ino)) return false;
  if (typeof before.dev === 'number' && !Number.isFinite(before.dev)) return false;
  if (typeof after.dev === 'number' && !Number.isFinite(after.dev)) return false;
  return BigInt(before.ino) === BigInt(after.ino) && BigInt(before.dev) === BigInt(after.dev);
}

function resolveConstants(override?: Partial<FsNoFollowConstants>): FsNoFollowConstants {
  return {
    O_NOFOLLOW: override && 'O_NOFOLLOW' in override ? override.O_NOFOLLOW : fs.constants.O_NOFOLLOW,
    O_CREAT: override?.O_CREAT ?? fs.constants.O_CREAT,
    O_EXCL: override?.O_EXCL ?? fs.constants.O_EXCL,
    O_TRUNC: override?.O_TRUNC ?? fs.constants.O_TRUNC,
  };
}

/**
 * Synchronous no-follow open. Callers pass flags WITHOUT `O_NOFOLLOW`
 * (e.g. `fs.constants.O_RDONLY`, `fs.constants.O_WRONLY | fs.constants.O_TRUNC`,
 * or `fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL`).
 */
export function openNoFollow(
  targetPath: string,
  flags: number,
  mode?: fs.Mode,
  opts: OpenNoFollowOptions = {},
): number {
  const platform = opts.platform ?? process.platform;
  const fsImpl: FsSyncLike = opts.fs ?? fs;
  const constants = resolveConstants(fsImpl.constants);

  const noFollow = platform !== 'win32' ? constants.O_NOFOLLOW : undefined;
  if (platform !== 'win32' && typeof noFollow === 'number' && noFollow !== 0) {
    const effectiveFlags = flags | noFollow;
    return mode !== undefined
      ? fsImpl.openSync(targetPath, effectiveFlags, mode)
      : fsImpl.openSync(targetPath, effectiveFlags);
  }

  const isCreat = (flags & constants.O_CREAT) !== 0;
  const isExcl = (flags & constants.O_EXCL) !== 0;
  const isTrunc = (flags & constants.O_TRUNC) !== 0;

  // Exclusive creation: refuse any existing entry (including a symlink or
  // junction) with EEXIST, matching POSIX open(O_CREAT | O_EXCL | O_NOFOLLOW).
  // When ENOENT, Windows CREATE_NEW atomically refuses to follow a link raced
  // into place between lstat and open.
  if (isCreat && isExcl) {
    let existed = false;
    try {
      fsImpl.lstatSync(targetPath, { bigint: true });
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (existed) {
      throw makeEexistError(targetPath);
    }
    return mode !== undefined
      ? fsImpl.openSync(targetPath, flags, mode)
      : fsImpl.openSync(targetPath, flags);
  }

  let before: StatLike;
  if (isCreat) {
    try {
      before = fsImpl.lstatSync(targetPath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const createFlags = (flags & ~constants.O_TRUNC) | constants.O_EXCL;
        return mode !== undefined
          ? fsImpl.openSync(targetPath, createFlags, mode)
          : fsImpl.openSync(targetPath, createFlags);
      }
      throw err;
    }
  } else {
    before = fsImpl.lstatSync(targetPath, { bigint: true });
  }

  // Node/libuv lstat reports both Windows symlinks (IO_REPARSE_TAG_SYMLINK)
  // and NTFS junctions (IO_REPARSE_TAG_MOUNT_POINT) as `isSymbolicLink() === true`.
  if (before.isSymbolicLink()) {
    throw makeEloopError(targetPath, 'symlink or junction refused');
  }

  // Strip O_TRUNC (and O_CREAT) so a symlink swapped in between lstat and open
  // cannot truncate an outside target before fstat catches the identity mismatch.
  const openFlags = flags & ~constants.O_CREAT & ~constants.O_TRUNC;
  const fd =
    mode !== undefined
      ? fsImpl.openSync(targetPath, openFlags, mode)
      : fsImpl.openSync(targetPath, openFlags);

  try {
    const after = fsImpl.fstatSync(fd, { bigint: true });
    if (after.isSymbolicLink() || !sameFileIdentity(before, after)) {
      throw makeEloopError(targetPath, 'file identity changed between lstat and open');
    }
    if (isTrunc) {
      fsImpl.ftruncateSync(fd, 0);
    }
    return fd;
  } catch (err) {
    try {
      fsImpl.closeSync(fd);
    } catch {
      // Preserve the original error if close also fails.
    }
    throw err;
  }
}

/**
 * Asynchronous no-follow open (`fsp.open` counterpart to `openNoFollow`).
 */
export async function openNoFollowAsync<H extends FileHandleLike = fsp.FileHandle>(
  targetPath: string,
  flags: number,
  mode?: fs.Mode,
  opts: OpenNoFollowAsyncOptions<H> = {},
): Promise<H> {
  const platform = opts.platform ?? process.platform;
  const fspImpl = (opts.fs ?? fsp) as FsAsyncLike<H>;
  const constants = resolveConstants(opts.constants);

  const noFollow = platform !== 'win32' ? constants.O_NOFOLLOW : undefined;
  if (platform !== 'win32' && typeof noFollow === 'number' && noFollow !== 0) {
    const effectiveFlags = flags | noFollow;
    return mode !== undefined
      ? fspImpl.open(targetPath, effectiveFlags, mode)
      : fspImpl.open(targetPath, effectiveFlags);
  }

  const isCreat = (flags & constants.O_CREAT) !== 0;
  const isExcl = (flags & constants.O_EXCL) !== 0;
  const isTrunc = (flags & constants.O_TRUNC) !== 0;

  if (isCreat && isExcl) {
    let existed = false;
    try {
      await fspImpl.lstat(targetPath, { bigint: true });
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (existed) {
      throw makeEexistError(targetPath);
    }
    return mode !== undefined
      ? fspImpl.open(targetPath, flags, mode)
      : fspImpl.open(targetPath, flags);
  }

  let before: StatLike;
  if (isCreat) {
    try {
      before = await fspImpl.lstat(targetPath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const createFlags = (flags & ~constants.O_TRUNC) | constants.O_EXCL;
        return mode !== undefined
          ? fspImpl.open(targetPath, createFlags, mode)
          : fspImpl.open(targetPath, createFlags);
      }
      throw err;
    }
  } else {
    before = await fspImpl.lstat(targetPath, { bigint: true });
  }

  if (before.isSymbolicLink()) {
    throw makeEloopError(targetPath, 'symlink or junction refused');
  }

  const openFlags = flags & ~constants.O_CREAT & ~constants.O_TRUNC;
  const handle =
    mode !== undefined
      ? await fspImpl.open(targetPath, openFlags, mode)
      : await fspImpl.open(targetPath, openFlags);

  try {
    const after = await handle.stat({ bigint: true });
    if (after.isSymbolicLink() || !sameFileIdentity(before, after)) {
      throw makeEloopError(targetPath, 'file identity changed between lstat and open');
    }
    if (isTrunc) {
      await handle.truncate(0);
    }
    return handle;
  } catch (err) {
    try {
      await handle.close();
    } catch {
      // Preserve the original error if close also fails.
    }
    throw err;
  }
}
