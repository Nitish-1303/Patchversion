import { execFileSync } from 'child_process';
import type net from 'net';

/**
 * OS peer credential inspection for AF_UNIX sockets.
 * Linux uses SO_PEERCRED (getsockopt level=SOL_SOCKET(1), optname=SO_PEERCRED(17)).
 * Windows does not support SO_PEERCRED on AF_UNIX / loopback sockets and returns null.
 */

export interface PeerCredentials {
  pid: number;
  uid: number;
  gid: number;
}

export type PeerCredReader = (socket: net.Socket) => PeerCredentials | null;

const LINUX_PEERCRED_SCRIPT =
  'import socket,struct,json;' +
  's=socket.fromfd(3,socket.AF_UNIX,socket.SOCK_STREAM);' +
  'p,u,g=struct.unpack("3i",s.getsockopt(1,17,12));' +
  'print(json.dumps([p,u,g]))';

export function readLinuxSocketPeerCred(socket: net.Socket): PeerCredentials | null {
  if (process.platform !== 'linux') {
    return null;
  }
  const handle = (socket as unknown as { _handle?: { fd?: number } })._handle;
  const fd = handle?.fd;
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
    return null;
  }
  try {
    const raw = execFileSync('python3', ['-c', LINUX_PEERCRED_SCRIPT], {
      stdio: ['ignore', 'pipe', 'pipe', fd],
      encoding: 'utf8',
      timeout: 2_000,
    }).trim();
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      !parsed.every((item) => typeof item === 'number' && Number.isInteger(item) && item >= 0)
    ) {
      return null;
    }
    return {
      pid: parsed[0] as number,
      uid: parsed[1] as number,
      gid: parsed[2] as number,
    };
  } catch {
    return null;
  }
}
