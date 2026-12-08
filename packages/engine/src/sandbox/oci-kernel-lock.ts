import fs from 'fs';
import {
  constants,
  flockSync,
  getNativeModuleSource,
  lockFileExSync,
  unlockFileExSync,
  useNativeModule as loadNativeModule,
} from 'fs-ext-extra-prebuilt';

/**
 * OS lock for one guest record.
 * The descriptor stays open until release. Crash closes it and the kernel drops the lock.
 * This module does not delete the lock file.
 */

const LOCK_RANGE_LOW = 0xffff0000;

export interface OciHeldLock {
  readonly lockPath: string;
  matches(): boolean;
  release(): void;
}

export class OciLockBusyError extends Error {
  readonly code = 'EWOULDBLOCK' as const;

  constructor() {
    super('OCI record lock is busy.');
    this.name = 'OciLockBusyError';
  }
}

export class OciLockAbortError extends Error {
  readonly code = 'ABORT' as const;

  constructor() {
    super('OCI lock wait was aborted.');
    this.name = 'OciLockAbortError';
  }
}

export class OciLockIdentityError extends Error {
  readonly code = 'EIDENTITY' as const;

  constructor() {
    super('OCI lock path identity changed.');
    this.name = 'OciLockIdentityError';
  }
}

let prebuildReady = false;

function requirePrebuild(): void {
  if (prebuildReady) return;
  try {
    loadNativeModule('prebuilt');
  } catch {
    throw new Error('OCI kernel lock prebuild is unavailable.');
  }
  if (getNativeModuleSource() !== 'prebuilt') {
    throw new Error('OCI kernel lock prebuild is unavailable.');
  }
  prebuildReady = true;
}

function isLockBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EWOULDBLOCK' || code === 'EAGAIN' || code === 'EBUSY';
}

function openLockFile(lockPath: string): number {
  try {
    return fs.openSync(lockPath, 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    return fs.openSync(lockPath, 'wx+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return fs.openSync(lockPath, 'r+');
  }
}

export function descriptorMatchesPath(fd: number, lockPath: string): boolean {
  try {
    const opened = fs.fstatSync(fd);
    const named = fs.statSync(lockPath);
    return opened.dev === named.dev && opened.ino === named.ino && opened.ino !== 0;
  } catch {
    return false;
  }
}

function lockExclusive(fd: number): void {
  if (process.platform === 'win32') {
    lockFileExSync(
      fd,
      constants.LOCKFILE_EXCLUSIVE_LOCK | constants.LOCKFILE_FAIL_IMMEDIATELY,
      0,
      0,
      LOCK_RANGE_LOW,
      0,
    );
    return;
  }
  if (process.platform === 'linux') {
    flockSync(fd, 'exnb');
    return;
  }
  throw new Error('OCI lock platform is unsupported.');
}

function unlockExclusive(fd: number): void {
  if (process.platform === 'win32') {
    unlockFileExSync(fd, 0, 0, LOCK_RANGE_LOW, 0);
    return;
  }
  if (process.platform === 'linux') {
    flockSync(fd, 'un');
    return;
  }
  throw new Error('OCI lock platform is unsupported.');
}

export function acquireOciRecordLock(lockPath: string, waitMs = 0): OciHeldLock {
  if (waitMs !== 0) {
    throw new Error('OCI kernel lock acquisition is non-blocking. Positive waits must yield outside the kernel lock.');
  }
  requirePrebuild();
  const fd = openLockFile(lockPath);
  try {
    lockExclusive(fd);
    if (!descriptorMatchesPath(fd, lockPath)) {
      throw new OciLockIdentityError();
    }
    let released = false;
    return {
      lockPath,
      matches: () => !released && descriptorMatchesPath(fd, lockPath),
      release: () => {
        if (released) return;
        released = true;
        try {
          unlockExclusive(fd);
        } finally {
          fs.closeSync(fd);
        }
      },
    };
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor is already closed.
    }
    if (error instanceof OciLockIdentityError) throw error;
    if (isLockBusy(error)) throw new OciLockBusyError();
    throw error;
  }
}

export async function acquireOciKernelLockYielding(
  lockPath: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<OciHeldLock> {
  const started = Date.now();
  for (;;) {
    if (signal?.aborted) throw new OciLockAbortError();
    try {
      return acquireOciRecordLock(lockPath, 0);
    } catch (error) {
      if (!(error instanceof OciLockBusyError)) throw error;
      if (waitMs <= 0 || Date.now() - started >= waitMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
