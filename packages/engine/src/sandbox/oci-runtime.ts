import { spawn } from 'child_process';
import path from 'path';
import { portableRelativePathViolations } from './isolation-contract';
import { OCI_GUEST_ENV, OCI_GUEST_USER, type OciWorkerLimits, approvedRootlessDockerHost, assessDockerSecurityOptions, dockerCreateArguments, guestBootstrapCommand } from './oci-guest-policy';

/**
 * Runtime boundary used by the OCI worker.
 * FakeOciRuntime is a test double. A passing fake test is not isolation evidence.
 */

export interface OciRuntimeProbe {
  available: boolean;
  healthy: boolean;
  daemonMode: 'rootless' | 'rootful' | 'unknown' | 'absent';
  acceptableDaemon: boolean;
  imageDigest: string | null;
  message: string;
}

export interface OciCreateSpec {
  runId: string;
  imageDigest: string;
  command: string[];
  env: Record<string, string>;
  limits: OciWorkerLimits;
  inputs: { relativePath: string; bytes: Buffer }[];
  network: 'none';
  readOnlyRoot: true;
  user: typeof OCI_GUEST_USER;
  capDrop: 'ALL';
  seccomp: 'default';
  hostMounts: readonly [];
  guestName?: string;
  labels?: Readonly<Record<string, string>>;
  clearEntrypoint?: boolean;
}

export interface OciCollectedFile {
  relativePath: string;
  kind: 'file' | 'symlink' | 'directory' | 'missing';
  bytes?: Buffer;
  symlinkTarget?: string;
  /** Optional hash reported by a runtime. The worker recomputes its own and rejects a disagreement. */
  guestSha256?: string | null;
}

export interface OciWaitResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  reaped: boolean;
  /** The tmpfs sentinel is present. The guest may still be running, so this is not an exit code. */
  outputsReady?: boolean;
}

export interface OciCollectedResult {
  files: OciCollectedFile[];
  exitCode: number | null;
}

export type GuestLookup = 'absent' | 'present' | 'unknown';

export interface OciCreateOptions {
  /** Called after local checks and immediately before the Docker create spawn. */
  beforeCreateSpawn?: () => void;
  /** Called immediately before a post-create kill or remove. Throws to refuse both. */
  assertStillOwner?: () => void;
}

export interface LabeledGuestInfo {
  guestId: string;
  labels: Record<string, string>;
  stateText: string;
}

export interface OciRuntime {
  readonly name: string;
  probe(expectedImageDigest: string): Promise<OciRuntimeProbe>;
  create(spec: OciCreateSpec, options?: OciCreateOptions): Promise<{ guestId: string }>;
  wait(guestId: string, timeoutMs: number, signal: AbortSignal): Promise<OciWaitResult>;
  kill(guestId: string): Promise<{ reaped: boolean }>;
  collect(guestId: string, relativePaths: readonly string[], assertStillOwner: () => void): Promise<OciCollectedResult>;
  remove(guestId: string): Promise<{ removed: boolean }>;
  lookupGuest(guestId: string): Promise<GuestLookup>;
  listGuestsByLabel?(labelKey: string): Promise<LabeledGuestInfo[] | null>;
}

export interface DockerCliResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  /** False only when this call returned before spawn. Every post-spawn result is true. */
  spawned: boolean;
}

export interface DockerCli {
  exec(args: readonly string[], stdin?: Buffer): Promise<DockerCliResult>;
}

export type OciGuestFailureCode = 'CREATE_FAILED' | 'WORKSPACE_UNAVAILABLE' | 'STAGING_FAILED' | 'CLEANUP_FAILED';

export class OciGuestError extends Error {
  readonly spawned: boolean;

  constructor(
    message: string,
    readonly failureCode: OciGuestFailureCode,
    readonly guestId: string | null,
    readonly started: boolean,
    spawned = false,
  ) {
    super(message);
    this.name = 'OciGuestError';
    this.spawned = spawned;
  }
}

function cliDetail(result: DockerCliResult): string {
  const text = result.stderr.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 400);
  return text ? ` ${text}` : '';
}

function guestMissing(detail: string): boolean {
  const text = detail.toLowerCase();
  return text.includes('no such container') || text.includes('no such object');
}

function guestExec(guestId: string, argv: readonly string[], stdin: boolean): string[] {
  const cleared = [
    '/usr/bin/env', '-i',
    `PATH=${OCI_GUEST_ENV.PATH}`,
    `CI=${OCI_GUEST_ENV.CI}`,
    `NODE_ENV=${OCI_GUEST_ENV.NODE_ENV}`,
    ...argv,
  ];
  return stdin
    ? ['exec', '-i', '-u', OCI_GUEST_USER, guestId, ...cleared]
    : ['exec', '-u', OCI_GUEST_USER, guestId, ...cleared];
}

const STAGE_PARENT = [
  "const fs=require('fs'); const path=require('path');",
  "const target=process.argv[1];",
  "if(typeof target!=='string'||!target.startsWith('/workspace/')) process.exit(2);",
  "const relative=path.relative('/workspace', target);",
  "if(relative.startsWith('..')||path.isAbsolute(relative)) process.exit(2);",
  "let current='/workspace';",
  "for (const part of relative.split('/')) {",
  "  if(!part||part==='.'||part==='..') process.exit(2);",
  "  current=current+'/'+part;",
  "  try { const st=fs.lstatSync(current); if(st.isSymbolicLink()||!st.isDirectory()) process.exit(3); }",
  "  catch(error){ if(!error||error.code!=='ENOENT') process.exit(2); fs.mkdirSync(current); }",
  "}",
].join('');

const STAGE_FILE = [
  "const fs=require('fs'); const target=process.argv[1];",
  "if(typeof target!=='string'||!target.startsWith('/workspace/')||target.includes('/../')) process.exit(2);",
  "if(!fs.constants.O_NOFOLLOW) process.exit(2);",
  "const flags=fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW;",
  "const fd=fs.openSync(target, flags, 0o644);",
  "const data=fs.readFileSync(0); fs.writeSync(fd, data); fs.closeSync(fd);",
].join('');

const READ_FILE = [
  "const fs=require('fs'); const target=process.argv[1];",
  "if(typeof target!=='string'||!target.startsWith('/workspace/')||target.includes('/../')) process.exit(2);",
  "if(!fs.constants.O_NOFOLLOW) process.exit(2);",
  "let fd; try { fd=fs.openSync(target, fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW); }",
  "catch(error){ process.exit(error&&error.code==='ELOOP'?3:2); }",
  "const st=fs.fstatSync(fd); if(!st.isFile()) process.exit(4);",
  "const chunks=[]; let size=0; const buf=Buffer.alloc(65536);",
  "for(;;){ const n=fs.readSync(fd, buf, 0, buf.length, null); if(!n) break; size+=n; if(size>8*1024*1024) process.exit(5); chunks.push(Buffer.from(buf.subarray(0,n))); }",
  "fs.closeSync(fd); process.stdout.write(Buffer.concat(chunks));",
].join('');

const WORKSPACE_CHECK = [
  '/usr/bin/grep -q "^tmpfs /workspace " /proc/mounts',
  'test -w /workspace',
  'test "$(/usr/bin/stat -c %u /workspace)" = 65534',
  'test "$(/usr/bin/stat -c %g /workspace)" = 65534',
  '/bin/touch /workspace/.tpb-writable',
  '/bin/rm -f /workspace/.tpb-writable',
].join(' && ');

export class ExecFileDockerCli implements DockerCli {
  constructor(
    private readonly command: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  exec(args: readonly string[], stdin?: Buffer): Promise<DockerCliResult> {
    if (!approvedRootlessDockerHost(this.env)) {
      return Promise.resolve({
        code: 126,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('rootless-socket-required'),
        spawned: false,
      });
    }
    return new Promise((resolve) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      let spawned = false;
      const finish = (result: DockerCliResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const child = spawn(this.command, [...args], {
        shell: false,
        windowsHide: true,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.on('spawn', () => {
        spawned = true;
      });
      const timer = setTimeout(() => child.kill(), 20_000);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout.push(chunk);
        if (Buffer.concat(stdout).length > 8 * 1024 * 1024) child.kill();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr.push(chunk);
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        finish(error.code === 'ENOENT' && !spawned
          ? { code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from('docker-not-found'), spawned: false }
          : { code: 1, stdout: Buffer.concat(stdout), stderr: Buffer.from(error.message), spawned });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        finish({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), spawned });
      });
      child.stdin?.end(stdin ?? Buffer.alloc(0));
    });
  }
}

function absentProbe(message: string): OciRuntimeProbe {
  return {
    available: false,
    healthy: false,
    daemonMode: 'absent',
    acceptableDaemon: false,
    imageDigest: null,
    message,
  };
}

export class DockerCliRuntime implements OciRuntime {
  readonly name = 'docker-cli-rootless';

  constructor(private readonly cli: DockerCli) {}

  async probe(expectedImageDigest: string): Promise<OciRuntimeProbe> {
    const info = await this.cli.exec(['info', '--format', '{{json .SecurityOptions}}']);
    if (info.code === 126) return absentProbe('The rootless user socket is not configured. Docker Desktop and the rootful socket are not used.');
    if (info.code === 127) return absentProbe('Docker executable is not available.');
    if (info.code !== 0) return absentProbe('Docker info failed. The runtime is unavailable.');
    let options: string[] = [];
    try {
      const parsed = JSON.parse(info.stdout.toString('utf8')) as unknown;
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
        return absentProbe('Docker security options were not a string list.');
      }
      options = parsed as string[];
    } catch {
      return absentProbe('Docker security options were not valid JSON.');
    }
    const assessment = assessDockerSecurityOptions(options);
    if (!assessment.acceptableDaemon) {
      return {
        available: true,
        healthy: false,
        daemonMode: assessment.daemonMode,
        acceptableDaemon: false,
        imageDigest: null,
        message: assessment.message,
      };
    }
    const inspected = await this.cli.exec(['image', 'inspect', '--format', '{{.Id}}', expectedImageDigest]);
    const imageDigest = inspected.stdout.toString('utf8').trim();
    const matches = inspected.code === 0 && imageDigest === expectedImageDigest;
    return {
      available: true,
      healthy: matches,
      daemonMode: 'rootless',
      acceptableDaemon: true,
      imageDigest: matches ? imageDigest : imageDigest.startsWith('sha256:') ? imageDigest : null,
      message: matches ? 'Rootless daemon and pinned image digest match.' : 'The local image digest does not match the pin.',
    };
  }

  async create(spec: OciCreateSpec, options?: OciCreateOptions): Promise<{ guestId: string }> {
    const probe = await this.probe(spec.imageDigest);
    if (!probe.acceptableDaemon || !probe.healthy) {
      throw new Error('OCI runtime refused to create a guest.');
    }
    const guestId = spec.guestName ?? `tpb-${spec.runId}`;
    options?.beforeCreateSpawn?.();
    const created = await this.cli.exec(dockerCreateArguments({
      runId: spec.runId,
      imageDigest: spec.imageDigest,
      command: guestBootstrapCommand(spec.command),
      limits: spec.limits,
      guestName: guestId,
      labels: spec.labels,
      clearEntrypoint: spec.clearEntrypoint,
    }));
    if (!created.spawned) {
      throw new OciGuestError(`OCI guest creation failed.${cliDetail(created)}`, 'CREATE_FAILED', null, false, false);
    }
    if (created.code !== 0) {
      throw new OciGuestError(`OCI guest creation failed.${cliDetail(created)}`, 'CREATE_FAILED', null, false, true);
    }
    let started = false;
    try {
      const start = await this.cli.exec(['start', guestId]);
      if (start.code !== 0) throw new OciGuestError(`OCI guest start failed.${cliDetail(start)}`, 'CREATE_FAILED', guestId, false);
      started = true;
      const workspace = await this.cli.exec(guestExec(guestId, ['/bin/sh', '-c', WORKSPACE_CHECK], false));
      if (workspace.code !== 0) {
        throw new OciGuestError(`OCI workspace is not a writable tmpfs.${cliDetail(workspace)}`, 'WORKSPACE_UNAVAILABLE', guestId, true);
      }
      await this.stageInputs(guestId, spec);
      const released = await this.cli.exec(guestExec(guestId, ['/bin/sh', '-c', '/bin/touch /workspace/.tpb-ready'], false));
      if (released.code !== 0) throw new OciGuestError(`OCI workspace release failed.${cliDetail(released)}`, 'STAGING_FAILED', guestId, true);
      return { guestId };
    } catch (error) {
      const failure = error instanceof OciGuestError
        ? error
        : new OciGuestError('OCI guest creation failed.', 'CREATE_FAILED', guestId, started);
      const cleaned = await this.confirmStoppedAndRemoved(guestId, started, options?.assertStillOwner);
      if (!cleaned) throw new OciGuestError(failure.message, 'CLEANUP_FAILED', guestId, started);
      throw failure;
    }
  }

  async wait(guestId: string, timeoutMs: number, signal: AbortSignal): Promise<OciWaitResult> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) return { exitCode: null, timedOut: false, cancelled: true, reaped: false };
      const state = await this.cli.exec(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', guestId]);
      if (state.code !== 0) {
        if (!state.spawned || guestMissing(state.stderr.toString('utf8'))) {
          return { exitCode: null, timedOut: false, cancelled: false, reaped: false };
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      const [running, exitText] = state.stdout.toString('utf8').trim().split(/\s+/);
      if (running === 'false') {
        const exitCode = Number.parseInt(exitText ?? '', 10);
        return { exitCode: Number.isInteger(exitCode) ? exitCode : null, timedOut: false, cancelled: false, reaped: true };
      }
      const ready = await this.cli.exec(guestExec(guestId, ['/bin/sh', '-c', 'test -f /workspace/.tpb-exit'], false));
      if (ready.code === 0) {
        return { exitCode: null, timedOut: false, cancelled: false, reaped: false, outputsReady: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { exitCode: null, timedOut: true, cancelled: false, reaped: false };
  }

  async kill(guestId: string): Promise<{ reaped: boolean }> {
    const killed = await this.cli.exec(['kill', guestId]);
    const inspected = await this.cli.exec(['inspect', '--format', '{{.State.Running}}', guestId]);
    if (inspected.code !== 0) {
      return { reaped: guestMissing(`${killed.stderr.toString('utf8')} ${inspected.stderr.toString('utf8')}`) };
    }
    return { reaped: inspected.stdout.toString('utf8').trim() === 'false' };
  }

  async collect(guestId: string, relativePaths: readonly string[], assertStillOwner: () => void): Promise<OciCollectedResult> {
    const probe = await this.cli.exec(['inspect', '--format', '{{.State.Running}}', guestId]);
    if (probe.code !== 0) throw new Error('OCI output collection requires a confirmed guest.');
    const running = probe.stdout.toString('utf8').trim();
    if (running !== 'true' && running !== 'false') throw new Error('OCI output collection requires a confirmed guest.');
    if (running === 'true') {
      const finished = await this.cli.exec(guestExec(guestId, ['/bin/sh', '-c', 'test -f /workspace/.tpb-exit'], false));
      if (finished.code !== 0) throw new Error('OCI output collection requires a finished workload.');
    }
    const files: OciCollectedFile[] = [];
    for (const relativePath of relativePaths) {
        if (portableRelativePathViolations(relativePath).length > 0) {
          files.push({ relativePath, kind: 'missing' });
          continue;
        }
        const guestPath = `/workspace/${relativePath}`;
        const body = await this.cli.exec(guestExec(guestId, ['/usr/local/bin/node', '-e', READ_FILE, '--', guestPath], false));
        if (body.code === 3) {
          files.push({ relativePath, kind: 'symlink', symlinkTarget: 'refused' });
          continue;
        }
        if (body.code === 4) {
          files.push({ relativePath, kind: 'directory' });
          continue;
        }
        if (body.code !== 0) {
          files.push({ relativePath, kind: 'missing' });
          continue;
        }
        files.push({ relativePath, kind: 'file', bytes: body.stdout });
      }
      if (running === 'true') {
        assertStillOwner();
        const released = await this.cli.exec(guestExec(guestId, ['/bin/sh', '-c', '/bin/touch /workspace/.tpb-collected'], false));
        if (released.code !== 0) {
          throw new OciGuestError('OCI guest was not confirmed stopped after output collection.', 'CLEANUP_FAILED', guestId, true);
        }
        assertStillOwner();
        const waited = await this.cli.exec(['wait', guestId]);
        const stopped = waited.code === 0
          ? await this.cli.exec(['inspect', '--format', '{{.State.Running}}', guestId])
          : { code: 1, stdout: Buffer.alloc(0) };
        if (waited.code !== 0 || stopped.code !== 0 || stopped.stdout.toString('utf8').trim() !== 'false') {
          throw new OciGuestError('OCI guest was not confirmed stopped after output collection.', 'CLEANUP_FAILED', guestId, true);
        }
        const parsed = Number.parseInt(waited.stdout.toString('utf8').trim(), 10);
        return { files, exitCode: Number.isInteger(parsed) ? parsed : null };
      }
      const stoppedCode = await this.cli.exec(['inspect', '--format', '{{.State.ExitCode}}', guestId]);
      const parsed = Number.parseInt(stoppedCode.stdout.toString('utf8').trim(), 10);
      return { files, exitCode: stoppedCode.code === 0 && Number.isInteger(parsed) ? parsed : null };
  }

  private async stageInputs(guestId: string, spec: OciCreateSpec): Promise<void> {
    if (spec.inputs.length > 32) throw new OciGuestError('OCI inputs exceed the file count.', 'STAGING_FAILED', guestId, true);
    const total = spec.inputs.reduce((sum, input) => sum + input.bytes.length, 0);
    if (total > spec.limits.maxDiskMb * 1024 * 1024) {
      throw new OciGuestError('OCI inputs exceed the workspace.', 'STAGING_FAILED', guestId, true);
    }
    for (const input of spec.inputs) {
      if (portableRelativePathViolations(input.relativePath).length > 0) {
        throw new OciGuestError('OCI input path escapes the workspace.', 'STAGING_FAILED', guestId, true);
      }
      const parent = path.posix.dirname(input.relativePath);
      if (parent !== '.') {
        const made = await this.cli.exec(guestExec(guestId, ['/usr/local/bin/node', '-e', STAGE_PARENT, '--', `/workspace/${parent}`], false));
        if (made.code !== 0) throw new OciGuestError(`OCI input directory creation failed.${cliDetail(made)}`, 'STAGING_FAILED', guestId, true);
      }
      const written = await this.cli.exec(
        guestExec(guestId, ['/usr/local/bin/node', '-e', STAGE_FILE, '--', `/workspace/${input.relativePath}`], true),
        input.bytes,
      );
      if (written.code !== 0) throw new OciGuestError(`OCI input copy failed.${cliDetail(written)}`, 'STAGING_FAILED', guestId, true);
    }
  }

  private async confirmStoppedAndRemoved(
    guestId: string,
    started: boolean,
    assertStillOwner?: () => void,
  ): Promise<boolean> {
    if (started) {
      assertStillOwner?.();
      const reaped = await this.kill(guestId);
      if (!reaped.reaped) return false;
    }
    assertStillOwner?.();
    const removed = await this.remove(guestId);
    return removed.removed;
  }

  async remove(guestId: string): Promise<{ removed: boolean }> {
    const removed = await this.cli.exec(['rm', '-f', guestId]);
    if (removed.code === 0) return { removed: true };
    return { removed: guestMissing(removed.stderr.toString('utf8')) };
  }

  async lookupGuest(guestId: string): Promise<GuestLookup> {
    let inspected: DockerCliResult;
    try {
      inspected = await this.cli.exec(['inspect', '--format', '{{.State.Running}}', guestId]);
    } catch {
      return 'unknown';
    }
    if (!inspected.spawned) return 'unknown';
    if (inspected.code === 0) return 'present';
    if (guestMissing(inspected.stderr.toString('utf8'))) return 'absent';
    return 'unknown';
  }

  async listGuestsByLabel(labelKey: string): Promise<LabeledGuestInfo[] | null> {
    let listed: DockerCliResult;
    try {
      listed = await this.cli.exec(['ps', '-a', '--filter', `label=${labelKey}`, '--format', '{{json .}}']);
    } catch {
      return null;
    }
    if (!listed.spawned || listed.code !== 0) return null;
    const text = listed.stdout.toString('utf8').trim();
    if (!text) return [];
    const results: LabeledGuestInfo[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { Names?: unknown; Labels?: unknown; State?: unknown };
        const rawName = typeof parsed.Names === 'string' ? parsed.Names.split(',')[0]?.trim() ?? '' : '';
        if (!rawName) continue;
        const labels: Record<string, string> = {};
        if (typeof parsed.Labels === 'string' && parsed.Labels.length > 0) {
          for (const pair of parsed.Labels.split(',')) {
            const eq = pair.indexOf('=');
            if (eq > 0) {
              labels[pair.slice(0, eq)] = pair.slice(eq + 1);
            }
          }
        }
        results.push({
          guestId: rawName,
          labels,
          stateText: typeof parsed.State === 'string' ? parsed.State : 'unknown',
        });
      } catch {
        return null;
      }
    }
    return results;
  }
}

export type FakeGuestBehavior = 'success' | 'timeout' | 'hold' | 'create-fails' | 'create-ambiguous' | 'kill-fails' | 'remove-fails' | 'probe-fails';

interface FakeGuest {
  spec: OciCreateSpec;
  running: boolean;
  failKill: boolean;
  failRemove: boolean;
  finishWait?: (result: OciWaitResult) => void;
}

/**
 * In-memory runtime for worker tests. It does not start a container.
 * Success here does not establish qualified isolation.
 */
export class FakeOciRuntime implements OciRuntime {
  readonly name = 'fake-oci-runtime';
  readonly createCalls: OciCreateSpec[] = [];
  readonly killCalls: string[] = [];
  readonly removeCalls: string[] = [];
  private readonly guests = new Map<string, FakeGuest>();
  private readonly outputs = new Map<string, OciCollectedFile[]>();
  private readonly createdWaiters: Array<() => void> = [];
  lookupOverride: ((guestId: string) => Promise<GuestLookup>) | null = null;

  constructor(
    private readonly options: {
      available?: boolean;
      healthy?: boolean;
      daemonMode?: OciRuntimeProbe['daemonMode'];
      imageDigest?: string | null;
      behavior?: FakeGuestBehavior;
    } = {},
  ) {}

  async probe(): Promise<OciRuntimeProbe> {
    const available = this.options.available !== false;
    const daemonMode = this.options.daemonMode ?? (available ? 'rootless' : 'absent');
    const acceptableDaemon = available && daemonMode === 'rootless';
    const healthy = available && acceptableDaemon && this.options.healthy !== false;
    return {
      available,
      healthy,
      daemonMode,
      acceptableDaemon,
      imageDigest: this.options.imageDigest ?? null,
      message: acceptableDaemon ? 'Fake rootless runtime.' : 'Fake runtime is not an accepted daemon.',
    };
  }

  setOutputs(runId: string, files: OciCollectedFile[]): void {
    this.outputs.set(runId, files);
  }

  isRunning(guestId: string): boolean {
    return this.guests.get(guestId)?.running === true;
  }

  seedRunning(spec: OciCreateSpec, guestId: string): void {
    this.guests.set(guestId, { spec, running: true, failKill: false, failRemove: false });
  }

  async waitUntilCreated(): Promise<void> {
    if (this.createCalls.length > 0) return;
    await new Promise<void>((resolve) => {
      this.createdWaiters.push(resolve);
    });
  }

  async create(spec: OciCreateSpec, options?: OciCreateOptions): Promise<{ guestId: string }> {
    this.createCalls.push(spec);
    this.createdWaiters.splice(0).forEach((resolve) => resolve());
    if (this.options.behavior === 'create-fails') throw new Error('OCI guest creation failed.');
    if (this.options.behavior === 'create-ambiguous') {
      options?.beforeCreateSpawn?.();
      throw new OciGuestError('OCI guest creation failed.', 'CREATE_FAILED', null, false, true);
    }
    options?.beforeCreateSpawn?.();
    const guestId = spec.guestName ?? `fake-${spec.runId}`;
    this.guests.set(guestId, {
      spec,
      running: true,
      failKill: this.options.behavior === 'kill-fails',
      failRemove: this.options.behavior === 'remove-fails',
    });
    return { guestId };
  }

  async wait(guestId: string, _timeoutMs: number, signal: AbortSignal): Promise<OciWaitResult> {
    const guest = this.guests.get(guestId);
    if (!guest) return { exitCode: null, timedOut: false, cancelled: true, reaped: false };
    if (this.options.behavior === 'timeout' || this.options.behavior === 'kill-fails') {
      return {
        exitCode: null,
        timedOut: this.options.behavior === 'timeout',
        cancelled: false,
        reaped: false,
      };
    }
    if (this.options.behavior === 'probe-fails') {
      guest.running = false;
      return { exitCode: 1, timedOut: false, cancelled: false, reaped: true };
    }
    if (this.options.behavior === 'hold') {
      return new Promise((resolve) => {
        const finish = (result: OciWaitResult) => resolve(result);
        guest.finishWait = finish;
        if (signal.aborted) finish({ exitCode: null, timedOut: false, cancelled: true, reaped: false });
        else signal.addEventListener('abort', () => finish({ exitCode: null, timedOut: false, cancelled: true, reaped: false }), { once: true });
      });
    }
    guest.running = false;
    return { exitCode: 0, timedOut: false, cancelled: false, reaped: true };
  }

  async kill(guestId: string): Promise<{ reaped: boolean }> {
    this.killCalls.push(guestId);
    const guest = this.guests.get(guestId);
    if (!guest || guest.failKill) return { reaped: false };
    guest.running = false;
    guest.finishWait?.({ exitCode: null, timedOut: false, cancelled: true, reaped: false });
    guest.finishWait = undefined;
    return { reaped: true };
  }

  async collect(guestId: string, relativePaths: readonly string[], assertStillOwner: () => void): Promise<OciCollectedResult> {
    assertStillOwner();
    const guest = this.guests.get(guestId);
    const exitCode = this.options.behavior === 'probe-fails' ? 1 : 0;
    if (!guest) {
      return { files: relativePaths.map((relativePath) => ({ relativePath, kind: 'missing' as const })), exitCode: null };
    }
    const staged = this.outputs.get(guest.spec.runId);
    if (staged) return { files: staged.map((file) => ({ ...file })), exitCode };
    return {
      files: relativePaths.map((relativePath) => ({
        relativePath,
        kind: 'file' as const,
        bytes: Buffer.from(`output:${guest.spec.runId}:${relativePath}`),
      })),
      exitCode,
    };
  }

  async remove(guestId: string): Promise<{ removed: boolean }> {
    this.removeCalls.push(guestId);
    const guest = this.guests.get(guestId);
    if (!guest || guest.failRemove) return { removed: false };
    this.guests.delete(guestId);
    return { removed: true };
  }

  async lookupGuest(guestId: string): Promise<GuestLookup> {
    if (this.lookupOverride) return this.lookupOverride(guestId);
    return this.guests.has(guestId) ? 'present' : 'absent';
  }

  async listGuestsByLabel(labelKey: string): Promise<LabeledGuestInfo[] | null> {
    const out: LabeledGuestInfo[] = [];
    for (const [guestId, guest] of this.guests.entries()) {
      const labels = guest.spec.labels ? { ...guest.spec.labels } : {};
      if (!(labelKey in labels)) continue;
      out.push({
        guestId,
        labels,
        stateText: guest.running ? 'running' : 'exited',
      });
    }
    return out;
  }
}

export function guestEnvironment(): Record<string, string> {
  return { ...OCI_GUEST_ENV };
}
