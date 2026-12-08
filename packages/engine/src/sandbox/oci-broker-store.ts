import { createRequire } from 'module';
import {
  BROKER_DEFAULT_LEASE_TTL_MS,
  BROKER_RUN_STATES,
  TERMINAL_OUTCOMES,
  brokerGuestName,
  type AdmissionCapabilityClaims,
  type BrokerRunState,
  type TerminalOutcome,
} from './oci-broker-protocol';

/**
 * Durable SQLite WAL state machine for tpb-runtime-broker.
 * Never spawns Docker; all ownership, epoch, generation, sequence, lease,
 * quarantine, and terminal-outcome invariants are enforced inside BEGIN IMMEDIATE.
 */

interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase;
}

const nodeRequire = createRequire(__filename);

function openDatabaseSync(dbPath: string): SqliteDatabase {
  const sqlite = nodeRequire('node:sqlite') as NodeSqliteModule;
  return new sqlite.DatabaseSync(dbPath);
}

export class BrokerEpochSupersededError extends Error {
  readonly code = 'EPOCH_SUPERSEDED' as const;

  constructor(expectedEpoch: number, observedEpoch: number) {
    super(`Broker epoch superseded (expected ${expectedEpoch}, observed ${observedEpoch}).`);
    this.name = 'BrokerEpochSupersededError';
  }
}

export class BrokerStoreRejectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BrokerStoreRejectionError';
  }
}

export interface BrokerRunRecord {
  runId: string;
  brokerEpoch: number;
  brokerGen: number;
  ownerUid: number;
  workerPubKey: string;
  leaseExpiresAt: number;
  state: BrokerRunState;
  terminalOutcome: TerminalOutcome | null;
  daemonCreateUnproven: boolean;
  guestId: string | null;
  fixtureKey: 'lodash-repo' | 'sample-repo';
  expectedImageDigest: string;
  command: string[];
  limits: AdmissionCapabilityClaims['limits'];
  lastSeq: number;
  inFlightOpId: string | null;
  inFlightOp: string | null;
  lastOpSeq: number | null;
  lastOpResultJson: string | null;
  pendingOutcome: 'completed' | 'failed' | 'cancelled' | null;
  exitCode: number | null;
  collectedOutputsJson: string | null;
  createdAt: number;
  updatedAt: number;
  workspaceCleanedAt: number | null;
  lastSweepAt: number | null;
}

export interface BrokerAuditEvent {
  id: number;
  timestamp: number;
  brokerEpoch: number;
  runId: string;
  brokerGen: number;
  workerUid: number | null;
  stateFrom: string | null;
  stateTo: string;
  terminalOutcome: string | null;
  guestId: string | null;
  imageDigest: string | null;
  exitCode: number | null;
  durationMs: number | null;
  opId: string | null;
  detail: string | null;
}

export interface StartupReconcileReport {
  epoch: number;
  quarantinedCreateRunIds: string[];
  cleanupFailedRunIds: string[];
  interruptedAdmittedRunIds: string[];
  fencedRunningRunIds: string[];
}

export type DispatchResult =
  | { kind: 'dispatched'; record: BrokerRunRecord; guestId: string }
  | { kind: 'cached'; cachedResultJson: string };

const TERMINAL_EXECUTION_STATES = new Set<BrokerRunState>([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

const SWEEPER_LABEL_STATES = new Set<BrokerRunState>([
  'quarantined_create',
  'retired_unproven',
  'cleanup_failed',
]);

const ALLOWED_TRANSITIONS: Record<BrokerRunState, readonly BrokerRunState[]> = {
  admitted: ['create_dispatched', 'failed', 'interrupted'],
  create_dispatched: ['running', 'stop_dispatched', 'quarantined_create'],
  running: ['collect_dispatched', 'stop_dispatched'],
  collect_dispatched: ['stop_dispatched', 'cleanup_failed'],
  stop_dispatched: ['stop_dispatched', 'completed', 'failed', 'cancelled', 'interrupted', 'retired_unproven', 'cleanup_failed'],
  quarantined_create: ['quarantined_create', 'stop_dispatched', 'retired_unproven'],
  cleanup_failed: ['stop_dispatched'],
  retired_unproven: ['stop_dispatched'],
  completed: ['workspace_cleaned'],
  failed: ['workspace_cleaned'],
  cancelled: ['workspace_cleaned'],
  interrupted: ['workspace_cleaned'],
  workspace_cleaned: [],
};

function rowToRecord(row: Record<string, unknown>): BrokerRunRecord {
  return {
    runId: String(row.run_id),
    brokerEpoch: Number(row.broker_epoch),
    brokerGen: Number(row.broker_gen),
    ownerUid: Number(row.owner_uid),
    workerPubKey: String(row.worker_pub_key),
    leaseExpiresAt: Number(row.lease_expires_at),
    state: row.state as BrokerRunState,
    terminalOutcome: (row.terminal_outcome as TerminalOutcome | null) ?? null,
    daemonCreateUnproven: Number(row.daemon_create_unproven) === 1,
    guestId: row.guest_id === null ? null : String(row.guest_id),
    fixtureKey: row.fixture_key as 'lodash-repo' | 'sample-repo',
    expectedImageDigest: String(row.expected_image_digest),
    command: JSON.parse(String(row.command_json)) as string[],
    limits: JSON.parse(String(row.limits_json)) as AdmissionCapabilityClaims['limits'],
    lastSeq: Number(row.last_seq),
    inFlightOpId: row.in_flight_op_id === null ? null : String(row.in_flight_op_id),
    inFlightOp: row.in_flight_op === null ? null : String(row.in_flight_op),
    lastOpSeq: row.last_op_seq === null ? null : Number(row.last_op_seq),
    lastOpResultJson: row.last_op_result_json === null ? null : String(row.last_op_result_json),
    pendingOutcome: (row.pending_outcome as 'completed' | 'failed' | 'cancelled' | null) ?? null,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    collectedOutputsJson: row.collected_outputs_json === null ? null : String(row.collected_outputs_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    workspaceCleanedAt: row.workspace_cleaned_at === null ? null : Number(row.workspace_cleaned_at),
    lastSweepAt: row.last_sweep_at === null ? null : Number(row.last_sweep_at),
  };
}

export class RuntimeBrokerStore {
  private readonly db: SqliteDatabase;
  private activeEpoch = 0;
  private closed = false;

  constructor(readonly dbPath: string) {
    this.db = openDatabaseSync(dbPath);
    this.initializeSchema();
  }

  get currentEpoch(): number {
    return this.activeEpoch;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private initializeSchema(): void {
    const stateList = BROKER_RUN_STATES.map((s) => `'${s}'`).join(', ');
    const outcomeList = TERMINAL_OUTCOMES.map((o) => `'${o}'`).join(', ');
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS broker_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        current_epoch INTEGER NOT NULL,
        last_boot_id TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        broker_epoch INTEGER NOT NULL,
        broker_gen INTEGER NOT NULL,
        owner_uid INTEGER NOT NULL,
        worker_pub_key TEXT NOT NULL,
        lease_expires_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN (${stateList})),
        terminal_outcome TEXT CHECK (terminal_outcome IS NULL OR terminal_outcome IN (${outcomeList})),
        daemon_create_unproven INTEGER NOT NULL DEFAULT 0 CHECK (daemon_create_unproven IN (0, 1)),
        guest_id TEXT,
        fixture_key TEXT NOT NULL,
        expected_image_digest TEXT NOT NULL,
        command_json TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_lease_seq INTEGER NOT NULL DEFAULT 0,
        last_lease_op_seq INTEGER,
        last_lease_result_json TEXT,
        in_flight_op_id TEXT,
        in_flight_op TEXT,
        last_op_seq INTEGER,
        last_op_result_json TEXT,
        pending_outcome TEXT CHECK (pending_outcome IS NULL OR pending_outcome IN ('completed', 'failed', 'cancelled')),
        exit_code INTEGER,
        collected_outputs_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        workspace_cleaned_at INTEGER,
        last_sweep_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS consumed_jtis (
        jti TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        exp INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        broker_epoch INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        broker_gen INTEGER NOT NULL,
        worker_uid INTEGER,
        state_from TEXT,
        state_to TEXT NOT NULL,
        terminal_outcome TEXT,
        guest_id TEXT,
        image_digest TEXT,
        exit_code INTEGER,
        duration_ms INTEGER,
        op_id TEXT,
        detail TEXT
      );

      CREATE TRIGGER IF NOT EXISTS runs_immutable_terminal_outcome
      BEFORE UPDATE ON runs
      FOR EACH ROW
      WHEN OLD.terminal_outcome IS NOT NULL AND (NEW.terminal_outcome IS NULL OR NEW.terminal_outcome != OLD.terminal_outcome)
      BEGIN
        SELECT RAISE(ABORT, 'TERMINAL_OUTCOME_IMMUTABLE');
      END;

      DROP TRIGGER IF EXISTS runs_workspace_cleaned_guard;
      CREATE TRIGGER runs_workspace_cleaned_guard
      BEFORE UPDATE OF state ON runs
      FOR EACH ROW
      WHEN NEW.state = 'workspace_cleaned' AND OLD.state NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_CLEANUP_FORBIDDEN');
      END;
    `);
    const cols = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: unknown }>;
    const existingCols = new Set(cols.map((c) => String(c.name)));
    if (!existingCols.has('last_lease_seq')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN last_lease_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!existingCols.has('last_lease_op_seq')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN last_lease_op_seq INTEGER');
    }
    if (!existingCols.has('last_lease_result_json')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN last_lease_result_json TEXT');
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    if (this.closed) {
      throw new BrokerStoreRejectionError('BROKER_CLOSED', 'Broker SQLite store is closed.');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure after closed/aborted state.
      }
      throw error;
    }
  }

  private assertActiveEpochInTx(): number {
    const row = this.db.prepare('SELECT current_epoch FROM broker_meta WHERE id = 1').get();
    const dbEpoch = row ? Number(row.current_epoch) : 0;
    if (this.activeEpoch === 0 || dbEpoch !== this.activeEpoch) {
      throw new BrokerEpochSupersededError(this.activeEpoch, dbEpoch);
    }
    return dbEpoch;
  }

  private assertTransition(fromState: BrokerRunState, toState: BrokerRunState): void {
    const allowed = ALLOWED_TRANSITIONS[fromState];
    if (!allowed.includes(toState)) {
      throw new BrokerStoreRejectionError(
        'INVALID_TRANSITION',
        `Illegal transition ${fromState} -> ${toState}.`,
      );
    }
  }

  private recordAuditInTx(event: Omit<BrokerAuditEvent, 'id'>): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (
          timestamp, broker_epoch, run_id, broker_gen, worker_uid, state_from, state_to,
          terminal_outcome, guest_id, image_digest, exit_code, duration_ms, op_id, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.timestamp,
        event.brokerEpoch,
        event.runId,
        event.brokerGen,
        event.workerUid,
        event.stateFrom,
        event.stateTo,
        event.terminalOutcome,
        event.guestId,
        event.imageDigest,
        event.exitCode,
        event.durationMs,
        event.opId,
        event.detail,
      );
  }

  /**
   * Offline operator utility helper: adopts existing positive epoch from broker_meta
   * without bumping current_epoch or creating uninitialized broker metadata.
   */
  adoptExistingEpoch(): number {
    return this.withImmediateTx(() => {
      const meta = this.db.prepare('SELECT current_epoch FROM broker_meta WHERE id = 1').get();
      const epoch = meta ? Number(meta.current_epoch) : 0;
      if (!Number.isInteger(epoch) || epoch < 1) {
        throw new BrokerStoreRejectionError('STORE_UNINITIALIZED', 'Broker epoch metadata has not been initialized.');
      }
      this.activeEpoch = epoch;
      return epoch;
    });
  }

  /**
   * Startup atomically bumps current_epoch and reconciles any in-flight or active
   * pre-crash runs before the RPC socket is bound.
   */
  startupBumpEpochAndReconcile(nowMs = Date.now(), bootId: string | null = null): StartupReconcileReport {
    return this.withImmediateTx(() => {
      const meta = this.db.prepare('SELECT current_epoch FROM broker_meta WHERE id = 1').get();
      const nextEpoch = meta ? Number(meta.current_epoch) + 1 : 1;
      if (meta) {
        this.db
          .prepare('UPDATE broker_meta SET current_epoch = ?, last_boot_id = ?, updated_at = ? WHERE id = 1')
          .run(nextEpoch, bootId, nowMs);
      } else {
        this.db
          .prepare('INSERT INTO broker_meta (id, current_epoch, last_boot_id, updated_at) VALUES (1, ?, ?, ?)')
          .run(nextEpoch, bootId, nowMs);
      }
      this.activeEpoch = nextEpoch;

      const rows = this.db
        .prepare(
          `SELECT * FROM runs WHERE state IN ('admitted', 'create_dispatched', 'running', 'collect_dispatched', 'stop_dispatched')`,
        )
        .all()
        .map(rowToRecord);

      const quarantinedCreateRunIds: string[] = [];
      const cleanupFailedRunIds: string[] = [];
      const interruptedAdmittedRunIds: string[] = [];
      const fencedRunningRunIds: string[] = [];

      for (const row of rows) {
        const nextGen = row.brokerGen + 1;
        if (row.state === 'admitted') {
          this.assertTransition(row.state, 'interrupted');
          this.db
            .prepare(
              `UPDATE runs SET state = 'interrupted', terminal_outcome = 'interrupted', broker_gen = ?, in_flight_op_id = NULL, in_flight_op = NULL, updated_at = ? WHERE run_id = ?`,
            )
            .run(nextGen, nowMs, row.runId);
          interruptedAdmittedRunIds.push(row.runId);
          this.recordAuditInTx({
            timestamp: nowMs,
            brokerEpoch: nextEpoch,
            runId: row.runId,
            brokerGen: nextGen,
            workerUid: row.ownerUid,
            stateFrom: row.state,
            stateTo: 'interrupted',
            terminalOutcome: 'interrupted',
            guestId: row.guestId,
            imageDigest: row.expectedImageDigest,
            exitCode: null,
            durationMs: null,
            opId: row.inFlightOpId,
            detail: 'startup_reconcile_admitted',
          });
        } else if (row.state === 'create_dispatched') {
          this.assertTransition(row.state, 'quarantined_create');
          this.db
            .prepare(
              `UPDATE runs SET state = 'quarantined_create', broker_gen = ?, in_flight_op_id = NULL, in_flight_op = NULL, updated_at = ? WHERE run_id = ?`,
            )
            .run(nextGen, nowMs, row.runId);
          quarantinedCreateRunIds.push(row.runId);
          this.recordAuditInTx({
            timestamp: nowMs,
            brokerEpoch: nextEpoch,
            runId: row.runId,
            brokerGen: nextGen,
            workerUid: row.ownerUid,
            stateFrom: row.state,
            stateTo: 'quarantined_create',
            terminalOutcome: null,
            guestId: row.guestId,
            imageDigest: row.expectedImageDigest,
            exitCode: null,
            durationMs: null,
            opId: row.inFlightOpId,
            detail: 'startup_reconcile_create_dispatched',
          });
        } else if (row.state === 'collect_dispatched' || row.state === 'stop_dispatched') {
          this.assertTransition(row.state, 'cleanup_failed');
          this.db
            .prepare(
              `UPDATE runs SET state = 'cleanup_failed', broker_gen = ?, in_flight_op_id = NULL, in_flight_op = NULL, updated_at = ? WHERE run_id = ?`,
            )
            .run(nextGen, nowMs, row.runId);
          cleanupFailedRunIds.push(row.runId);
          this.recordAuditInTx({
            timestamp: nowMs,
            brokerEpoch: nextEpoch,
            runId: row.runId,
            brokerGen: nextGen,
            workerUid: row.ownerUid,
            stateFrom: row.state,
            stateTo: 'cleanup_failed',
            terminalOutcome: null,
            guestId: row.guestId,
            imageDigest: row.expectedImageDigest,
            exitCode: null,
            durationMs: null,
            opId: row.inFlightOpId,
            detail: `startup_reconcile_${row.state}`,
          });
        } else if (row.state === 'running') {
          this.db
            .prepare(
              `UPDATE runs SET broker_gen = ?, lease_expires_at = ?, updated_at = ? WHERE run_id = ?`,
            )
            .run(nextGen, nowMs, nowMs, row.runId);
          fencedRunningRunIds.push(row.runId);
          this.recordAuditInTx({
            timestamp: nowMs,
            brokerEpoch: nextEpoch,
            runId: row.runId,
            brokerGen: nextGen,
            workerUid: row.ownerUid,
            stateFrom: row.state,
            stateTo: 'running',
            terminalOutcome: null,
            guestId: row.guestId,
            imageDigest: row.expectedImageDigest,
            exitCode: null,
            durationMs: null,
            opId: null,
            detail: 'startup_fenced_running',
          });
        }
      }

      return {
        epoch: nextEpoch,
        quarantinedCreateRunIds,
        cleanupFailedRunIds,
        interruptedAdmittedRunIds,
        fencedRunningRunIds,
      };
    });
  }

  acquireRun(
    claims: AdmissionCapabilityClaims,
    peerUid: number,
    leaseTtlMs = BROKER_DEFAULT_LEASE_TTL_MS,
    nowMs = Date.now(),
  ): BrokerRunRecord {
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      if (claims.workerUid !== peerUid) {
        throw new BrokerStoreRejectionError('UNAUTHORIZED', 'Peer UID does not match capability workerUid.');
      }
      if (claims.exp <= nowMs) {
        throw new BrokerStoreRejectionError('CAPABILITY_EXPIRED', 'Admission capability has expired.');
      }
      this.db.prepare('DELETE FROM consumed_jtis WHERE exp <= ?').run(nowMs);
      const existingJti = this.db.prepare('SELECT jti FROM consumed_jtis WHERE jti = ?').get(claims.jti);
      if (existingJti) {
        throw new BrokerStoreRejectionError('REPLAY', 'Admission capability jti has already been consumed.');
      }
      const existingRun = this.db.prepare('SELECT run_id FROM runs WHERE run_id = ?').get(claims.runId);
      if (existingRun) {
        throw new BrokerStoreRejectionError('DUPLICATE_RUN', 'This runId is already recorded and cannot be reused.');
      }

      const leaseExpiresAt = nowMs + Math.max(1_000, Math.min(leaseTtlMs, BROKER_DEFAULT_LEASE_TTL_MS * 3));
      this.db
        .prepare('INSERT INTO consumed_jtis (jti, run_id, exp, consumed_at) VALUES (?, ?, ?, ?)')
        .run(claims.jti, claims.runId, claims.exp, nowMs);
      this.db
        .prepare(
          `INSERT INTO runs (
            run_id, broker_epoch, broker_gen, owner_uid, worker_pub_key, lease_expires_at,
            state, terminal_outcome, daemon_create_unproven, guest_id,
            fixture_key, expected_image_digest, command_json, limits_json,
            last_seq, in_flight_op_id, in_flight_op, created_at, updated_at
          ) VALUES (?, ?, 1, ?, ?, ?, 'admitted', NULL, 0, NULL, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)`,
        )
        .run(
          claims.runId,
          epoch,
          peerUid,
          claims.workerPubKey,
          leaseExpiresAt,
          claims.fixtureKey,
          claims.expectedImageDigest,
          JSON.stringify(claims.command),
          JSON.stringify(claims.limits),
          nowMs,
          nowMs,
        );
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId: claims.runId,
        brokerGen: 1,
        workerUid: peerUid,
        stateFrom: null,
        stateTo: 'admitted',
        terminalOutcome: null,
        guestId: null,
        imageDigest: claims.expectedImageDigest,
        exitCode: null,
        durationMs: null,
        opId: null,
        detail: 'acquire_run',
      });
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(claims.runId)!);
    });
  }

  private validateWorkerOwnershipInTx(
    runId: string,
    brokerEpoch: number,
    brokerGen: number,
    peerUid: number,
    seq: number,
    nowMs: number,
    allowCachedSeq = true,
    leaseChannel = false,
  ): { record: BrokerRunRecord; cachedResultJson: string | null } {
    const activeEpoch = this.assertActiveEpochInTx();
    if (brokerEpoch !== activeEpoch) {
      throw new BrokerStoreRejectionError('EPOCH_STALE', 'Worker brokerEpoch does not match active broker epoch.');
    }
    const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
    if (!raw) {
      throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
    }
    const record = rowToRecord(raw);
    if (record.ownerUid !== peerUid) {
      throw new BrokerStoreRejectionError('UNAUTHORIZED', 'Peer UID does not own this run.');
    }
    if (record.brokerEpoch !== activeEpoch) {
      throw new BrokerStoreRejectionError('EPOCH_STALE', 'Run ownership epoch was invalidated by broker restart.');
    }
    if (record.brokerGen !== brokerGen) {
      throw new BrokerStoreRejectionError('STALE_GENERATION', 'Worker generation is stale.');
    }
    if (leaseChannel) {
      const lastLeaseOpSeq = raw.last_lease_op_seq === null ? null : Number(raw.last_lease_op_seq);
      const lastLeaseResultJson = raw.last_lease_result_json === null ? null : String(raw.last_lease_result_json);
      const lastLeaseSeq = Number(raw.last_lease_seq ?? 0);
      if (allowCachedSeq && lastLeaseOpSeq === seq && lastLeaseResultJson !== null) {
        return { record, cachedResultJson: lastLeaseResultJson };
      }
      if (record.leaseExpiresAt <= nowMs) {
        throw new BrokerStoreRejectionError('LEASE_EXPIRED', 'Worker lease has expired.');
      }
      if (seq <= lastLeaseSeq) {
        throw new BrokerStoreRejectionError('REPLAY_SEQUENCE', 'Sequence number must be strictly increasing.');
      }
      return { record, cachedResultJson: null };
    }
    if (allowCachedSeq && record.lastOpSeq === seq && record.lastOpResultJson !== null) {
      return { record, cachedResultJson: record.lastOpResultJson };
    }
    if (record.leaseExpiresAt <= nowMs) {
      throw new BrokerStoreRejectionError('LEASE_EXPIRED', 'Worker lease has expired.');
    }
    if (seq <= record.lastSeq) {
      throw new BrokerStoreRejectionError('REPLAY_SEQUENCE', 'Sequence number must be strictly increasing.');
    }
    return { record, cachedResultJson: null };
  }

  renewLease(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    opId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  }): { kind: 'renewed'; leaseExpiresAt: number } | { kind: 'cached'; cachedResultJson: string } {
    const nowMs = params.nowMs ?? Date.now();
    const ttl = params.leaseTtlMs ?? BROKER_DEFAULT_LEASE_TTL_MS;
    return this.withImmediateTx(() => {
      const { record, cachedResultJson } = this.validateWorkerOwnershipInTx(
        params.runId,
        params.brokerEpoch,
        params.brokerGen,
        params.peerUid,
        params.seq,
        nowMs,
        true,
        true,
      );
      if (cachedResultJson !== null) {
        return { kind: 'cached', cachedResultJson };
      }
      if (record.state !== 'admitted' && record.state !== 'create_dispatched' && record.state !== 'running') {
        throw new BrokerStoreRejectionError('INVALID_TRANSITION', `Cannot renew lease in state ${record.state}.`);
      }
      const nextExpiry = Math.max(record.leaseExpiresAt, nowMs + ttl);
      const responseJson = JSON.stringify({
        ok: true,
        method: 'renew_lease',
        leaseExpiresAt: nextExpiry,
        qualifiedIsolation: false,
        hostProcessFallback: false,
      });
      this.db
        .prepare(
          `UPDATE runs SET lease_expires_at = ?, last_lease_seq = ?, last_lease_op_seq = ?, last_lease_result_json = ?, updated_at = ? WHERE run_id = ?`,
        )
        .run(nextExpiry, params.seq, params.seq, responseJson, nowMs, params.runId);
      return { kind: 'renewed', leaseExpiresAt: nextExpiry };
    });
  }

  stopAdmittedPreCreate(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    opId: string;
    pendingOutcome: 'completed' | 'failed' | 'cancelled';
    detail: string;
    nowMs?: number;
  }): { kind: 'transitioned'; record: BrokerRunRecord } | { kind: 'cached'; cachedResultJson: string } {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const { record, cachedResultJson } = this.validateWorkerOwnershipInTx(
        params.runId,
        params.brokerEpoch,
        params.brokerGen,
        params.peerUid,
        params.seq,
        nowMs,
      );
      if (cachedResultJson !== null) {
        return { kind: 'cached', cachedResultJson };
      }
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'Another operation is in flight for this run.');
      }
      if (record.state !== 'admitted') {
        throw new BrokerStoreRejectionError(
          'INVALID_TRANSITION',
          `Pre-create stop requires admitted state, found ${record.state}.`,
        );
      }
      if (params.pendingOutcome === 'completed') {
        throw new BrokerStoreRejectionError(
          'INVALID_TRANSITION',
          'Cannot mark a pre-create run completed without guest execution.',
        );
      }
      const targetState = params.pendingOutcome === 'failed' ? 'failed' : 'interrupted';
      this.assertTransition(record.state, targetState);
      this.db
        .prepare(
          `UPDATE runs SET state = ?, terminal_outcome = ?, last_seq = ?, updated_at = ? WHERE run_id = ?`,
        )
        .run(targetState, targetState, params.seq, nowMs, params.runId);
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: record.brokerEpoch,
        runId: params.runId,
        brokerGen: record.brokerGen,
        workerUid: params.peerUid,
        stateFrom: record.state,
        stateTo: targetState,
        terminalOutcome: targetState,
        guestId: null,
        imageDigest: record.expectedImageDigest,
        exitCode: null,
        durationMs: null,
        opId: params.opId,
        detail: params.detail,
      });
      return {
        kind: 'transitioned',
        record: rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!),
      };
    });
  }

  failAdmittedPreCreate(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    opId: string;
    detail: string;
    nowMs?: number;
  }): BrokerRunRecord {
    const res = this.stopAdmittedPreCreate({ ...params, pendingOutcome: 'failed' });
    if (res.kind === 'cached') {
      return this.getRun(params.runId)!;
    }
    return res.record;
  }

  interruptAdmittedPreCreate(runId: string, detail: string, nowMs = Date.now()): BrokerRunRecord {
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!raw) throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      const record = rowToRecord(raw);
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'Another operation is in flight for this run.');
      }
      this.assertTransition(record.state, 'interrupted');
      const nextGen = record.brokerGen + 1;
      this.db
        .prepare(
          `UPDATE runs SET state = 'interrupted', terminal_outcome = 'interrupted', broker_gen = ?, updated_at = ? WHERE run_id = ?`,
        )
        .run(nextGen, nowMs, runId);
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId,
        brokerGen: nextGen,
        workerUid: record.ownerUid,
        stateFrom: record.state,
        stateTo: 'interrupted',
        terminalOutcome: 'interrupted',
        guestId: null,
        imageDigest: record.expectedImageDigest,
        exitCode: null,
        durationMs: null,
        opId: null,
        detail,
      });
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)!);
    });
  }

  /**
   * Worker-initiated Docker operation dispatch. Commits WAL BEFORE Docker spawn.
   */
  dispatchWorkerDockerOp(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    opId: string;
    targetState: 'create_dispatched' | 'collect_dispatched' | 'stop_dispatched';
    opName: string;
    pendingOutcome?: 'completed' | 'failed' | 'cancelled' | null;
    exitCode?: number | null;
    collectedOutputsJson?: string | null;
    nowMs?: number;
  }): DispatchResult {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const { record, cachedResultJson } = this.validateWorkerOwnershipInTx(
        params.runId,
        params.brokerEpoch,
        params.brokerGen,
        params.peerUid,
        params.seq,
        nowMs,
      );
      if (cachedResultJson !== null) {
        return { kind: 'cached', cachedResultJson };
      }
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'An operation is already in flight for this run.');
      }
      this.assertTransition(record.state, params.targetState);
      const guestId = record.guestId ?? brokerGuestName(record.runId, record.brokerGen);
      this.db
        .prepare(
          `UPDATE runs
           SET state = ?,
               guest_id = ?,
               last_seq = ?,
               in_flight_op_id = ?,
               in_flight_op = ?,
               pending_outcome = COALESCE(?, pending_outcome),
               exit_code = COALESCE(?, exit_code),
               collected_outputs_json = COALESCE(?, collected_outputs_json),
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(
          params.targetState,
          guestId,
          params.seq,
          params.opId,
          params.opName,
          params.pendingOutcome ?? null,
          params.exitCode ?? null,
          params.collectedOutputsJson ?? null,
          nowMs,
          params.runId,
        );
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: record.brokerEpoch,
        runId: record.runId,
        brokerGen: record.brokerGen,
        workerUid: params.peerUid,
        stateFrom: record.state,
        stateTo: params.targetState,
        terminalOutcome: record.terminalOutcome,
        guestId,
        imageDigest: record.expectedImageDigest,
        exitCode: params.exitCode ?? record.exitCode,
        durationMs: null,
        opId: params.opId,
        detail: params.opName,
      });
      return {
        kind: 'dispatched',
        record: rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!),
        guestId,
      };
    });
  }

  /**
   * Internal recovery/sweeper dispatch. Bumps broker_gen to fence any stale worker
   * and sets in_flight_op_id atomically before spawning docker.
   */
  dispatchRecoveryStop(params: {
    runId: string;
    opId: string;
    reason: string;
    bumpGeneration?: boolean;
    nowMs?: number;
  }): { record: BrokerRunRecord; guestId: string } {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId);
      if (!raw) {
        throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      }
      const record = rowToRecord(raw);
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'An operation is already in flight for this run.');
      }
      this.assertTransition(record.state, 'stop_dispatched');
      const nextGen = params.bumpGeneration === false ? record.brokerGen : record.brokerGen + 1;
      const guestId = record.guestId ?? brokerGuestName(record.runId, record.brokerGen);
      this.db
        .prepare(
          `UPDATE runs
           SET state = 'stop_dispatched',
               broker_epoch = ?,
               broker_gen = ?,
               guest_id = ?,
               in_flight_op_id = ?,
               in_flight_op = ?,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(epoch, nextGen, guestId, params.opId, params.reason, nowMs, params.runId);
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId: record.runId,
        brokerGen: nextGen,
        workerUid: null,
        stateFrom: record.state,
        stateTo: 'stop_dispatched',
        terminalOutcome: record.terminalOutcome,
        guestId,
        imageDigest: record.expectedImageDigest,
        exitCode: record.exitCode,
        durationMs: null,
        opId: params.opId,
        detail: params.reason,
      });
      return {
        record: rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!),
        guestId,
      };
    });
  }

  completeDockerOp(params: {
    runId: string;
    opId: string;
    nextState: Exclude<BrokerRunState, 'admitted' | 'workspace_cleaned'>;
    terminalOutcome?: TerminalOutcome | null;
    exitCode?: number | null;
    collectedOutputsJson?: string | null;
    pendingOutcome?: 'completed' | 'failed' | 'cancelled' | null;
    cachedOpSeq?: number | null;
    cachedResultJson?: string | null;
    detail?: string | null;
    nowMs?: number;
  }): BrokerRunRecord {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId);
      if (!raw) {
        throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      }
      const record = rowToRecord(raw);
      if (record.inFlightOpId !== params.opId) {
        throw new BrokerStoreRejectionError('OPERATION_MISMATCH', 'In-flight operation id mismatch.');
      }
      this.assertTransition(record.state, params.nextState);
      if (TERMINAL_EXECUTION_STATES.has(params.nextState) && record.terminalOutcome === null && params.terminalOutcome !== params.nextState) {
        throw new BrokerStoreRejectionError('INVALID_OUTCOME', 'Terminal state requires matching terminalOutcome.');
      }
      if (params.nextState === 'retired_unproven' && record.terminalOutcome !== 'retired_unproven') {
        throw new BrokerStoreRejectionError('INVALID_OUTCOME', 'Returning to retired_unproven requires existing retired_unproven terminalOutcome.');
      }
      const nextGen = params.nextState === 'quarantined_create' ? record.brokerGen + 1 : record.brokerGen;
      const effectiveTerminalOutcome = record.terminalOutcome ?? params.terminalOutcome ?? null;
      this.db
        .prepare(
          `UPDATE runs
           SET state = ?,
               broker_gen = ?,
               terminal_outcome = COALESCE(?, terminal_outcome),
               exit_code = COALESCE(?, exit_code),
               collected_outputs_json = COALESCE(?, collected_outputs_json),
               pending_outcome = COALESCE(?, pending_outcome),
               last_op_seq = COALESCE(?, last_op_seq),
               last_op_result_json = COALESCE(?, last_op_result_json),
               in_flight_op_id = NULL,
               in_flight_op = NULL,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(
          params.nextState,
          nextGen,
          effectiveTerminalOutcome,
          params.exitCode ?? null,
          params.collectedOutputsJson ?? null,
          params.pendingOutcome ?? null,
          params.cachedOpSeq ?? null,
          params.cachedResultJson ?? null,
          nowMs,
          params.runId,
        );
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId: record.runId,
        brokerGen: nextGen,
        workerUid: record.ownerUid,
        stateFrom: record.state,
        stateTo: params.nextState,
        terminalOutcome: effectiveTerminalOutcome,
        guestId: record.guestId,
        imageDigest: record.expectedImageDigest,
        exitCode: params.exitCode ?? record.exitCode,
        durationMs: null,
        opId: params.opId,
        detail: params.detail ?? null,
      });
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!);
    });
  }

  recordCachedWorkerResult(params: {
    runId: string;
    seq: number;
    resultJson: string;
    nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    this.withImmediateTx(() => {
      this.assertActiveEpochInTx();
      this.db
        .prepare(
          'UPDATE runs SET last_op_seq = ?, last_op_result_json = ?, updated_at = ? WHERE run_id = ? AND (last_op_seq IS NULL OR last_op_seq < ?)',
        )
        .run(params.seq, params.resultJson, nowMs, params.runId, params.seq);
    });
  }

  markWorkspaceCleaned(runId: string, nowMs = Date.now()): BrokerRunRecord {
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!raw) {
        throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      }
      const record = rowToRecord(raw);
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'Cannot clean workspace while op is in flight.');
      }
      if (!TERMINAL_EXECUTION_STATES.has(record.state) || record.terminalOutcome === null) {
        throw new BrokerStoreRejectionError(
          'WORKSPACE_CLEANUP_FORBIDDEN',
          `Cannot clean workspace from state ${record.state}.`,
        );
      }
      this.assertTransition(record.state, 'workspace_cleaned');
      this.db
        .prepare(
          `UPDATE runs SET state = 'workspace_cleaned', workspace_cleaned_at = ?, updated_at = ? WHERE run_id = ?`,
        )
        .run(nowMs, nowMs, runId);
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId: record.runId,
        brokerGen: record.brokerGen,
        workerUid: null,
        stateFrom: record.state,
        stateTo: 'workspace_cleaned',
        terminalOutcome: record.terminalOutcome,
        guestId: record.guestId,
        imageDigest: record.expectedImageDigest,
        exitCode: record.exitCode,
        durationMs: null,
        opId: null,
        detail: 'workspace_cleaned',
      });
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)!);
    });
  }

  retireQuarantined(runId: string, inspectAbsentConfirmed: boolean, nowMs = Date.now()): BrokerRunRecord {
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      if (!inspectAbsentConfirmed) {
        throw new BrokerStoreRejectionError('RETIRE_REQUIRES_ABSENT', 'Cannot retire quarantined run while guest is present or unknown.');
      }
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!raw) {
        throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      }
      const record = rowToRecord(raw);
      if (record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'Cannot retire while an operation is in flight.');
      }
      this.assertTransition(record.state, 'retired_unproven');
      this.db
        .prepare(
          `UPDATE runs
           SET state = 'retired_unproven',
               terminal_outcome = 'retired_unproven',
               daemon_create_unproven = 1,
               last_sweep_at = ?,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(nowMs, nowMs, runId);
      this.recordAuditInTx({
        timestamp: nowMs,
        brokerEpoch: epoch,
        runId: record.runId,
        brokerGen: record.brokerGen,
        workerUid: null,
        stateFrom: record.state,
        stateTo: 'retired_unproven',
        terminalOutcome: 'retired_unproven',
        guestId: record.guestId,
        imageDigest: record.expectedImageDigest,
        exitCode: null,
        durationMs: null,
        opId: null,
        detail: 'operator_retire_unproven',
      });
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)!);
    });
  }

  touchSweepTimestamp(runId: string, nowMs = Date.now()): void {
    this.withImmediateTx(() => {
      this.assertActiveEpochInTx();
      this.db.prepare('UPDATE runs SET last_sweep_at = ?, updated_at = ? WHERE run_id = ?').run(nowMs, nowMs, runId);
    });
  }

  authorizeWaitRead(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    nowMs?: number;
  }): { record: BrokerRunRecord; cachedResultJson: string | null } {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const checked = this.validateWorkerOwnershipInTx(
        params.runId,
        params.brokerEpoch,
        params.brokerGen,
        params.peerUid,
        params.seq,
        nowMs,
      );
      if (checked.cachedResultJson !== null) return checked;
      if (checked.record.state !== 'running') {
        throw new BrokerStoreRejectionError('INVALID_STATE', `Cannot wait in state ${checked.record.state}.`);
      }
      if (checked.record.inFlightOpId !== null) {
        throw new BrokerStoreRejectionError('OPERATION_IN_PROGRESS', 'An operation is already in flight.');
      }
      this.db.prepare('UPDATE runs SET last_seq = ?, updated_at = ? WHERE run_id = ?').run(params.seq, nowMs, params.runId);
      return {
        record: rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!),
        cachedResultJson: null,
      };
    });
  }

  authorizeRecoverStatusRead(params: {
    runId: string;
    brokerEpoch: number;
    brokerGen: number;
    peerUid: number;
    seq: number;
    nowMs?: number;
  }): BrokerRunRecord {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const epoch = this.assertActiveEpochInTx();
      if (params.brokerEpoch !== epoch) {
        throw new BrokerStoreRejectionError('EPOCH_STALE', 'Worker brokerEpoch does not match active broker epoch.');
      }
      const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId);
      if (!raw) throw new BrokerStoreRejectionError('RUN_NOT_FOUND', 'Run record does not exist.');
      const record = rowToRecord(raw);
      if (record.ownerUid !== params.peerUid) {
        throw new BrokerStoreRejectionError('UNAUTHORIZED', 'Peer UID does not own this run.');
      }
      if (record.brokerGen !== params.brokerGen) {
        throw new BrokerStoreRejectionError('STALE_GENERATION', 'Worker generation is stale.');
      }
      if (params.seq <= record.lastSeq) {
        throw new BrokerStoreRejectionError('REPLAY_SEQUENCE', 'Sequence number must be strictly increasing.');
      }
      this.db.prepare('UPDATE runs SET last_seq = ?, updated_at = ? WHERE run_id = ?').run(params.seq, nowMs, params.runId);
      return rowToRecord(this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(params.runId)!);
    });
  }

  getRun(runId: string): BrokerRunRecord | null {
    const raw = this.db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
    return raw ? rowToRecord(raw) : null;
  }

  listExpiredLeases(nowMs = Date.now()): BrokerRunRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM runs
         WHERE state IN ('admitted', 'running', 'stop_dispatched')
           AND in_flight_op_id IS NULL
           AND lease_expires_at <= ?`,
      )
      .all(nowMs)
      .map(rowToRecord);
  }

  listCleanupFailedRuns(): BrokerRunRecord[] {
    return this.db
      .prepare(`SELECT * FROM runs WHERE state = 'cleanup_failed' AND in_flight_op_id IS NULL`)
      .all()
      .map(rowToRecord);
  }

  listQuarantinedAndRetiredRuns(): BrokerRunRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE state IN ('quarantined_create', 'retired_unproven') AND in_flight_op_id IS NULL`,
      )
      .all()
      .map(rowToRecord);
  }

  listSweeperWatchMap(): Map<string, BrokerRunRecord> {
    const map = new Map<string, BrokerRunRecord>();
    const rows = this.db.prepare('SELECT * FROM runs').all().map(rowToRecord);
    for (const row of rows) {
      if (SWEEPER_LABEL_STATES.has(row.state) || TERMINAL_EXECUTION_STATES.has(row.state) || row.state === 'workspace_cleaned') {
        map.set(row.runId, row);
      }
    }
    return map;
  }

  listPendingWorkspaceCleanups(): BrokerRunRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE state IN ('completed', 'failed', 'cancelled', 'interrupted') AND in_flight_op_id IS NULL`,
      )
      .all()
      .map(rowToRecord);
  }

  listAuditEvents(runId?: string): BrokerAuditEvent[] {
    const rows = runId
      ? this.db.prepare('SELECT * FROM audit_events WHERE run_id = ? ORDER BY id ASC').all(runId)
      : this.db.prepare('SELECT * FROM audit_events ORDER BY id ASC').all();
    return rows.map((row) => ({
      id: Number(row.id),
      timestamp: Number(row.timestamp),
      brokerEpoch: Number(row.broker_epoch),
      runId: String(row.run_id),
      brokerGen: Number(row.broker_gen),
      workerUid: row.worker_uid === null ? null : Number(row.worker_uid),
      stateFrom: row.state_from === null ? null : String(row.state_from),
      stateTo: String(row.state_to),
      terminalOutcome: row.terminal_outcome === null ? null : String(row.terminal_outcome),
      guestId: row.guest_id === null ? null : String(row.guest_id),
      imageDigest: row.image_digest === null ? null : String(row.image_digest),
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      opId: row.op_id === null ? null : String(row.op_id),
      detail: row.detail === null ? null : String(row.detail),
    }));
  }

  /** @internal Test helper only to simulate an external split-brain broker bumping epoch. */
  __testForceBumpEpoch(nowMs = Date.now()): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.prepare('SELECT current_epoch FROM broker_meta WHERE id = 1').get();
      const next = (meta ? Number(meta.current_epoch) : 0) + 1;
      this.db
        .prepare('UPDATE broker_meta SET current_epoch = ?, updated_at = ? WHERE id = 1')
        .run(next, nowMs);
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }
  }
}
