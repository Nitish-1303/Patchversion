import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * One state directory has one owner OS.
 * Supported: Windows local NTFS, and Linux/WSL2 local ext4 outside /mnt.
 * Shared Windows/WSL paths, drvfs, 9p, and network filesystems fail closed.
 */

const UNSUPPORTED = 'OCI state directory filesystem is unsupported.';
const acceptedWindowsRoots = new Set<string>();
const acceptedLinuxMounts = new Set<string>();

export function assertOciStateFilesystem(dir: string): { filesystem: 'NTFS' | 'ext4' } {
  const resolved = path.resolve(dir);
  if (process.platform === 'win32') {
    const root = path.parse(resolved).root.toLowerCase();
    if (acceptedWindowsRoots.has(root)) return { filesystem: 'NTFS' };
    assertWindowsLocalNtfs(resolved);
    acceptedWindowsRoots.add(root);
    return { filesystem: 'NTFS' };
  }
  if (process.platform === 'linux') {
    const mountinfo = readMountinfo();
    const mount = longestMount(resolved, mountinfo);
    if (acceptedLinuxMounts.has(mount) && ociLinuxMountFilesystem(resolved, mountinfo) === 'ext4') {
      return { filesystem: 'ext4' };
    }
    if (ociLinuxMountFilesystem(resolved, mountinfo) !== 'ext4') throw new Error(UNSUPPORTED);
    acceptedLinuxMounts.add(mount);
    return { filesystem: 'ext4' };
  }
  throw new Error(UNSUPPORTED);
}

export function ociLinuxMountFilesystem(targetPath: string, mountinfo: string): string {
  const normalized = targetPath.replace(/\\/g, '/');
  if (normalized === '/mnt' || normalized.startsWith('/mnt/')) throw new Error(UNSUPPORTED);
  let best = '';
  let filesystem = '';
  for (const line of mountinfo.split('\n')) {
    const parsed = parseMountinfoLine(line);
    if (!parsed) continue;
    if (!pathIsOnMount(parsed.mountPoint, normalized)) continue;
    if (parsed.mountPoint.length < best.length) continue;
    best = parsed.mountPoint;
    filesystem = parsed.filesystem;
  }
  if (filesystem !== 'ext4') throw new Error(UNSUPPORTED);
  if (best.length === 0) throw new Error(UNSUPPORTED);
  return filesystem;
}

function readMountinfo(): string {
  try {
    return fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    throw new Error(UNSUPPORTED);
  }
}

function assertWindowsLocalNtfs(resolved: string): void {
  const normalized = resolved.replace(/\//g, '\\').toLowerCase();
  if (normalized.startsWith('\\\\') || normalized.includes('wsl.localhost') || normalized.includes('wsl$')) {
    throw new Error(UNSUPPORTED);
  }
  const root = path.parse(resolved).root;
  if (!/^[a-zA-Z]:\\$/.test(root)) throw new Error(UNSUPPORTED);
  let stdout = '';
  try {
    stdout = execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$info = New-Object System.IO.DriveInfo ${JSON.stringify(root)}; if (-not $info.IsReady) { exit 3 }; Write-Output ($info.DriveFormat + '|' + $info.DriveType.ToString())`,
    ], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(UNSUPPORTED);
  }
  const [format, driveType] = stdout.split('|');
  if (format !== 'NTFS' || driveType !== 'Fixed') throw new Error(UNSUPPORTED);
}

function longestMount(targetPath: string, mountinfo: string): string {
  let best = '';
  for (const line of mountinfo.split('\n')) {
    const parsed = parseMountinfoLine(line);
    if (!parsed || !pathIsOnMount(parsed.mountPoint, targetPath)) continue;
    if (parsed.mountPoint.length >= best.length) best = parsed.mountPoint;
  }
  return best;
}

function parseMountinfoLine(line: string): { mountPoint: string; filesystem: string } | null {
  const separator = line.indexOf(' - ');
  if (separator < 0) return null;
  const left = line.slice(0, separator).split(' ');
  const right = line.slice(separator + 3).trim().split(/\s+/);
  if (left.length < 5 || right.length < 1) return null;
  return { mountPoint: unescapeMount(left[4]), filesystem: right[0] };
}

function unescapeMount(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function pathIsOnMount(mountPoint: string, targetPath: string): boolean {
  if (mountPoint === '/') return targetPath.startsWith('/');
  return targetPath === mountPoint || targetPath.startsWith(`${mountPoint}/`);
}
