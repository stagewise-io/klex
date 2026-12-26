import { createHash } from 'node:crypto';

import {
  type Client,
  createClient,
  type InStatement,
  type Row,
} from '@libsql/client';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import type { Config, KlexConfig } from '@/config';
import { assertCurrentSqliteStore } from '@/local-data';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import { messageRevision } from '@/session/chat/utils/message-revision';
import type { SessionKind } from '@/session/types';

import {
  type GenerationFailure,
  type GenerationHealthError,
  GenerationHealthErrorSchema,
} from './generation-health';
import {
  SESSION_HISTORY_RELATIVE_PATH,
  SESSION_HISTORY_STORE_DEFINITION,
} from './schema';
import {
  decodeSnapshots,
  encodeSnapshots,
  pruneSnapshots,
} from './snapshot-codec';
import type {
  ActivityMessage,
  ActivityQuery,
  ActivitySource,
  InputProjectionBinding,
  InputProjectionPlanRecord,
  SessionHistoryListPage,
  SessionHistoryListQuery,
  SessionHistoryMessage,
  SessionHistoryMessagesPage,
  SessionHistoryMessagesQuery,
  SessionHistoryRecord,
  SessionHistoryRecorder,
  SessionHistoryRecorderMetadata,
  SessionHistoryWindow,
  SessionHistoryWindowEntry,
  SessionHistoryWindowQuery,
} from './types';

export interface SessionHistoryDependencies {
  logging: RootLogger;
  dataDirectory: string;
  config: Pick<Config, 'get'>;
  issues?: BotIssueReporter;
  /** Clock override for tests. */
  now?: () => Date;
}

export interface InputProjectionReview {
  revision: string;
  batch: number;
  reasons: string[];
  plan?: InputProjectionPlanRecord;
}

export interface SessionHistory {
  recordInputProjectionFetch(revision: string, reason: string): Promise<void>;
  pendingInputProjectionReviews(): Promise<InputProjectionReview[]>;
  deferInputProjectionReview(review: InputProjectionReview): Promise<void>;
  completeInputProjectionReview(
    review: InputProjectionReview,
    replacement?: InputProjectionPlanRecord,
  ): Promise<void>;
  saveInputProjectionPlan(
    plan: InputProjectionPlanRecord,
  ): Promise<InputProjectionPlanRecord>;
  findInputProjectionPlan(
    family: string,
    shape: string,
  ): Promise<InputProjectionPlanRecord | undefined>;
  bindInputProjection(
    binding: InputProjectionBinding,
  ): Promise<InputProjectionBinding | undefined>;
  readInputProjection(
    sessionId: string,
    reference: string,
  ): Promise<
    | {
        binding: InputProjectionBinding;
        plan: InputProjectionPlanRecord | undefined;
        context: import('@/session/inbox').ContextDataUIPart;
      }
    | undefined
  >;
  start(): Promise<void>;
  activityAvailable(): boolean;
  subscribeActivity(listener: () => void): () => void;
  activityManifest(): Promise<ActivitySource[]>;
  readActivity(query: ActivityQuery): Promise<ActivityMessage[]>;
  /** Drain pending writes, then close the database. */
  close(): Promise<void>;
  openRecorder(meta: SessionHistoryRecorderMetadata): SessionHistoryRecorder;
  listSessions(query: SessionHistoryListQuery): Promise<SessionHistoryListPage>;
  getSession(instanceId: string): Promise<SessionHistoryRecord | undefined>;
  /** Returns `undefined` when the instance is unknown. */
  getMessages(
    instanceId: string,
    query: SessionHistoryMessagesQuery,
  ): Promise<SessionHistoryMessagesPage | undefined>;
  /**
   * Load the restorable window of a logical session: the latest checkpoint
   * header plus all later messages, or the newest messages within
   * `fallbackMaxBytes` when no checkpoint exists. Runs on the write queue,
   * so it observes every write enqueued before the call.
   */
  loadWindow(
    sessionId: string,
    query: SessionHistoryWindowQuery,
  ): Promise<SessionHistoryWindow>;
  /** Wait until all queued writes have completed. */
  flush(): Promise<void>;
  /** Run size-cap enforcement immediately on the write queue. */
  enforceSizeCap(): Promise<void>;
}

/** Thrown by `listSessions` when the cursor cannot be decoded. */
export class InvalidSessionHistoryCursorError extends Error {
  constructor() {
    super('Invalid session history cursor');
    this.name = 'InvalidSessionHistoryCursorError';
  }
}

type HistoryWriteOperation =
  | 'queue'
  | 'generation_health'
  | 'end'
  | 'sync'
  | 'enforcement';

/** One scope per operation, so one write's success never resolves another's failure. */
function historyIssueScope(operation: HistoryWriteOperation): string {
  return `session-history:${operation}`;
}

/** Default size cap of the stored message bytes (512 MiB). */
export const DEFAULT_SESSION_HISTORY_MAX_BYTES = 512 * 1024 * 1024;

/** Enforcement evicts down to this fraction of the cap. */
const EVICTION_TARGET_RATIO = 0.9;

/** Minimum interval between write-triggered enforcement runs. */
const ENFORCEMENT_THROTTLE_MS = 30_000;

/** Rows fetched per eviction query. */
const EVICTION_BATCH_SIZE = 200;

/**
 * Logical session whose restorable window is protected from size-cap
 * eviction. Only the default session is restored across restarts.
 */
const PROTECTED_SESSION_ID = 'default';

const SESSION_KINDS: readonly SessionKind[] = ['default', 'god', 'child'];

/**
 * Every this-many syncs hash every message, so an in-place mutation without
 * `markMessageChanged` is persisted late rather than never.
 */
const FULL_PASS_SYNC_INTERVAL = 50;

export function resolveSessionHistoryMaxBytes(
  config: Readonly<KlexConfig>,
): number {
  return config.sessionHistory?.maxBytes ?? DEFAULT_SESSION_HISTORY_MAX_BYTES;
}

/** Persisted state of one window message. */
interface RecordedEntry {
  ord: number;
  /**
   * Content hash as of the last committed write. Content decides what is
   * rewritten; see {@link RecorderState.written} for when hashing is skipped.
   */
  hash: string;
  /** Instance that wrote the row (differs for restored messages). */
  instanceId: string;
  /** Checkpoint headers keep their `ord` outside the window order. */
  isCheckpoint: boolean;
  /**
   * False for a committed checkpoint header that has not appeared in a
   * synced window yet; its absence must not delete the row.
   */
  seen: boolean;
}

/** Per-instance write state. Entries are only mutated on the write queue. */
class RecorderState implements SessionHistoryRecorder {
  /** Persisted window messages by message ID. */
  entries = new Map<string, RecordedEntry>();
  /**
   * IDs announced as trimmed. Written synchronously by the session, consumed
   * by the next sync, so a sync that runs after the trim forgets instead of
   * deleting them.
   */
  readonly pendingTrimmed = new Set<string>();
  /**
   * Hash and in-place revision of each message object as of its last
   * committed sync. A sync skips serializing and hashing a message whose
   * object, revision and hash are unchanged. Mutation sites call
   * `markMessageChanged`; periodic full passes bound the damage of a missed
   * one.
   */
  written = new WeakMap<
    ExtendedUIMessage,
    { hash: string; revision: number }
  >();
  /** Syncs since the last one that hashed every message. */
  syncsSinceFullPass = 0;
  /** Rows written by this instance minus rolled-back ones. */
  messageCount = 0;
  inserted = false;
  ended = false;
  pending: (() => readonly ExtendedUIMessage[]) | null = null;
  lastGetter: (() => readonly ExtendedUIMessage[]) | null = null;
  scheduled = false;

  constructor(
    readonly meta: SessionHistoryRecorderMetadata,
    private readonly store: SessionHistoryModule,
  ) {}

  get instanceId(): string {
    return this.meta.instanceId;
  }

  recordGenerationFailure(
    failure: GenerationFailure,
    kind: GenerationHealthError['kind'],
    consecutiveFailures: number,
  ): Promise<void> {
    if (this.ended) return Promise.resolve();
    return this.store.enqueue(() =>
      this.store.runGenerationHealth(this, {
        ...failure,
        kind,
        consecutiveFailures,
      }),
    );
  }

  clearGenerationFailure(): Promise<void> {
    if (this.ended) return Promise.resolve();
    return this.store.enqueue(() => this.store.runGenerationHealth(this, null));
  }

  scheduleSync(getMessages: () => readonly ExtendedUIMessage[]): void {
    if (this.ended) return;
    this.pending = getMessages;
    this.lastGetter = getMessages;
    if (this.scheduled) return;
    this.scheduled = true;
    void this.store.enqueue(() => this.store.runSync(this));
  }

  seed(window: SessionHistoryWindow): void {
    for (const entry of window.entries) {
      this.entries.set(entry.message.id, {
        ord: entry.ord,
        hash: entry.hash,
        instanceId: entry.instanceId,
        isCheckpoint: entry.isCheckpoint,
        seen: true,
      });
    }
  }

  markTrimmed(messageIds: readonly string[]): void {
    for (const id of messageIds) this.pendingTrimmed.add(id);
  }

  commitCheckpoint(
    header: ExtendedUIMessage,
    coversThroughMessageId: string,
    getMessages: () => readonly ExtendedUIMessage[],
  ): Promise<void> {
    if (this.ended) {
      return Promise.reject(new Error('Session history recorder has ended'));
    }
    this.lastGetter = getMessages;
    return this.store.enqueueResult(() =>
      this.store.runCommitCheckpoint(
        this,
        header,
        coversThroughMessageId,
        getMessages,
      ),
    );
  }

  end(reason: string): Promise<void> {
    if (this.ended) return Promise.resolve();
    this.ended = true;
    return this.store.enqueue(() => this.store.runEnd(this, reason));
  }
}

class SessionHistoryModule implements SessionHistory {
  private client: Client | null = null;
  private started = false;
  /** Set once `close()` has closed the client; later writes are dropped. */
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private lastEnforcementAt = 0;
  private enforcementTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly liveRecorders = new Map<string, RecorderState>();
  /**
   * Next free `ord` per logical session. Valid because this process holds
   * the data-directory lock and every write goes through the queue.
   */
  private readonly nextOrds = new Map<string, number>();
  private readonly activityListeners = new Set<() => void>();

  activityAvailable(): boolean {
    return this.started && !this.closed;
  }

  subscribeActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  private notifyActivity(): void {
    for (const listener of this.activityListeners) {
      try {
        listener();
      } catch {
        /* Hints cannot interrupt persistence. */
      }
    }
  }

  activityManifest(): Promise<ActivitySource[]> {
    return this.enqueueResult(async () => {
      const rows = await this.requireClient().execute({
        sql: `SELECT ord, instance_id, message_id, byte_size, persisted_at, content_revision FROM messages
              WHERE session_id = 'default' AND is_checkpoint = 0 ORDER BY ord`,
        args: [],
      });
      return rows.rows.map((row) => this.activitySource(row));
    });
  }

  private activitySource(row: Row): ActivitySource {
    const ordinal = toNumber(row.ord);
    return {
      id: `history:${Buffer.from(JSON.stringify([ordinal, toText(row.instance_id), toText(row.message_id)])).toString('base64url')}`,
      ordinal,
      persistedAt: toText(row.persisted_at),
      bytes: toNumber(row.byte_size),
      revision:
        (toText(row.content_revision) || null) ??
        `${toText(row.persisted_at)}:${toNumber(row.byte_size)}`,
    };
  }

  readActivity(query: ActivityQuery): Promise<ActivityMessage[]> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      const rows = await client.execute({
        sql: `SELECT ord, instance_id, message_id, byte_size, persisted_at, content_revision FROM messages
              WHERE session_id = 'default' AND is_checkpoint = 0 AND ord > ? AND ord <= ?
              ORDER BY ord ${query.descending ? 'DESC' : 'ASC'} LIMIT ?`,
        args: [
          query.after ?? -1,
          query.through ?? Number.MAX_SAFE_INTEGER,
          Math.max(1, Math.min(200, Math.floor(query.limit ?? 200))),
        ],
      });
      let remaining = Math.max(
        0,
        Math.min(2_000_000, query.maxBytes ?? 2_000_000),
      );
      const result: ActivityMessage[] = [];
      for (const row of rows.rows) {
        const source = this.activitySource(row);
        // Stop at a page seam rather than marking affordable content as omitted.
        // An individually oversized source still advances with an explicit null body.
        if (
          (query.maxBytes ?? 2_000_000) > 0 &&
          source.bytes > remaining &&
          source.bytes <= Math.min(2_000_000, query.maxBytes ?? 2_000_000) &&
          result.length > 0
        )
          break;
        let message: ExtendedUIMessage | null = null;
        if (source.bytes <= remaining) {
          const content = await client.execute({
            sql: `SELECT content FROM messages WHERE session_id = 'default' AND ord = ?`,
            args: [source.ordinal],
          });
          message = await decodeSnapshots(
            client,
            toText(content.rows[0]?.content),
          );
          remaining -= source.bytes;
        }
        result.push({ ...source, message });
      }
      return query.descending ? result.reverse() : result;
    });
  }

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      dataDirectory: string;
      config: Pick<Config, 'get'>;
      issues?: BotIssueReporter;
      now: () => Date;
    },
  ) {}

  /** A failed health write also hides the failure from the issues badge. */
  private reportWriteFailure(
    operation: HistoryWriteOperation,
    error: unknown,
  ): void {
    this.deps.issues?.report({
      kind: 'history_write_failed',
      severity: 'degraded',
      component: 'session-history',
      scope: historyIssueScope(operation),
      category: operation,
      error,
    });
  }

  private resolveWrite(operation: HistoryWriteOperation): void {
    this.deps.issues?.resolve(historyIssueScope(operation));
  }

  async start(): Promise<void> {
    if (this.started) return;

    const dbPath = `${this.deps.dataDirectory}/${SESSION_HISTORY_RELATIVE_PATH}`;
    await assertCurrentSqliteStore(
      dbPath,
      SESSION_HISTORY_STORE_DEFINITION,
      this.deps.dataDirectory,
    );
    const client = createClient({ url: `file:${dbPath}` });
    try {
      // PRAGMAs must be executed individually.
      await client.execute('PRAGMA journal_mode=WAL');
      await client.execute('PRAGMA synchronous=NORMAL');

      const recovered = await client.execute({
        sql: `UPDATE sessions
              SET ended_at = updated_at, end_reason = 'unclean_shutdown'
              WHERE ended_at IS NULL`,
        args: [],
      });
      if (recovered.rowsAffected > 0) {
        this.deps.logger.info(
          { sessions: recovered.rowsAffected },
          'Marked unfinished session histories as unclean shutdown',
        );
      }
    } catch (error) {
      client.close();
      throw error;
    }

    this.client = client;
    this.closed = false;
    this.started = true;
    await this.enqueue(() => this.runEnforcement());

    this.deps.logger.info({ dbPath }, 'SessionHistory started');
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.enforcementTimer) {
      clearTimeout(this.enforcementTimer);
      this.enforcementTimer = null;
    }
    // Tasks may enqueue more work (a concurrent `end()`, enforcement after a
    // committed sync); drain until the queue stops growing.
    let current: Promise<void>;
    do {
      current = this.queue;
      await current;
    } while (current !== this.queue);
    this.client?.close();
    this.client = null;
    this.closed = true;
    this.liveRecorders.clear();
    this.nextOrds.clear();
    this.deps.logger.info('SessionHistory stopped');
  }

  flush(): Promise<void> {
    return this.queue;
  }

  enforceSizeCap(): Promise<void> {
    return this.enqueue(() => this.runEnforcement());
  }

  openRecorder(meta: SessionHistoryRecorderMetadata): SessionHistoryRecorder {
    const recorder = new RecorderState(meta, this);
    this.liveRecorders.set(meta.instanceId, recorder);
    return recorder;
  }

  /** Serialize `task` behind all queued writes. Never rejects. */
  enqueue(task: () => Promise<void>): Promise<void> {
    if (this.closed) {
      this.deps.logger.warn('Session history write dropped after close');
      return Promise.resolve();
    }
    const run = this.queue.then(task).then(
      () => this.resolveWrite('queue'),
      (error: unknown) => {
        this.deps.logger.error({ error }, 'Session history write task failed');
        this.reportWriteFailure('queue', error);
      },
    );
    this.queue = run;
    return run;
  }

  /**
   * Serialize `task` behind all queued writes and propagate its outcome.
   * The queue itself never rejects.
   */
  enqueueResult<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('SessionHistory is closed'));
    }
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async runCommitCheckpoint(
    recorder: RecorderState,
    header: ExtendedUIMessage,
    coversThroughMessageId: string,
    getMessages: () => readonly ExtendedUIMessage[],
  ): Promise<void> {
    const client = this.requireClient();
    // Persist the window first so the anchor and the raw tail are durable.
    recorder.pending = null;
    await this.writeSnapshot(client, recorder, [...getMessages()], {
      fullPass: true,
    });
    const anchor = recorder.entries.get(coversThroughMessageId);
    if (!anchor || anchor.isCheckpoint) {
      throw new Error(
        `Checkpoint anchor ${coversThroughMessageId} is not persisted`,
      );
    }
    const { meta } = recorder;
    const now = this.nowIso();
    const content = JSON.stringify(header);
    const snapshotStatements: InStatement[] = [];
    const storedContent = encodeSnapshots(content, snapshotStatements);
    const ord = await this.peekOrd(client, meta.sessionId);
    await client.batch(
      [
        ...snapshotStatements,
        {
          sql: `INSERT INTO messages (
                  session_id, ord, instance_id, message_id, role, content,
                  byte_size, persisted_at, is_checkpoint, covers_through_ord
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          args: [
            meta.sessionId,
            ord,
            meta.instanceId,
            header.id,
            header.role,
            storedContent,
            Buffer.byteLength(content, 'utf8'),
            now,
            anchor.ord,
          ],
        },
        ...this.sessionTotalsStatements(
          meta.instanceId,
          recorder.messageCount + 1,
          new Set(),
          now,
        ),
      ],
      'write',
    );
    this.nextOrds.set(meta.sessionId, ord + 1);
    recorder.messageCount++;
    const hash = hashContent(content);
    recorder.entries.set(header.id, {
      ord,
      hash,
      instanceId: meta.instanceId,
      isCheckpoint: true,
      seen: false,
    });
    recorder.written.set(header, { hash, revision: messageRevision(header) });
    this.maybeScheduleEnforcement();
  }

  /** Next free `ord` of `sessionId`; callers advance the cache on commit. */
  private async peekOrd(client: Client, sessionId: string): Promise<number> {
    const cached = this.nextOrds.get(sessionId);
    if (cached !== undefined) return cached;
    const result = await client.execute({
      sql: 'SELECT COALESCE(MAX(ord), -1) + 1 AS next FROM messages WHERE session_id = ?',
      args: [sessionId],
    });
    const next = toNumber(result.rows[0]?.next);
    this.nextOrds.set(sessionId, next);
    return next;
  }

  /** Session-row bookkeeping after a write by `recorder`. */
  private sessionTotalsStatements(
    instanceId: string,
    messageCount: number,
    touchedInstances: ReadonlySet<string>,
    now: string,
    /** Rows of other instances this write rolled back. */
    removedByInstance: ReadonlyMap<string, number> = new Map(),
  ): InStatement[] {
    const others = [...touchedInstances].filter((id) => id !== instanceId);
    const statements: InStatement[] = [
      {
        sql: `UPDATE sessions SET
                message_count = ?,
                byte_size = (
                  SELECT COALESCE(SUM(byte_size), 0) FROM messages WHERE instance_id = ?
                ),
                updated_at = ?
              WHERE instance_id = ?`,
        args: [messageCount, instanceId, now, instanceId],
      },
    ];
    // Restored rows of earlier instances may have been rewritten or rolled
    // back. `message_count` survives eviction, so decrement, not recount.
    for (const other of others) {
      statements.push({
        sql: `UPDATE sessions SET
                message_count = MAX(0, message_count - ?),
                byte_size = (
                  SELECT COALESCE(SUM(byte_size), 0) FROM messages WHERE instance_id = ?
                )
              WHERE instance_id = ?`,
        args: [removedByInstance.get(other) ?? 0, other, other],
      });
    }
    return statements;
  }

  async runSync(recorder: RecorderState): Promise<void> {
    recorder.scheduled = false;
    const getMessages = recorder.pending;
    recorder.pending = null;
    if (!getMessages) return;
    const committed = await this.syncRecorder(recorder, getMessages);
    if (committed) this.maybeScheduleEnforcement();
  }

  async runGenerationHealth(
    recorder: RecorderState,
    failure:
      | (GenerationFailure &
          Pick<GenerationHealthError, 'kind' | 'consecutiveFailures'>)
      | null,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const { meta } = recorder;
      const now = this.nowIso();
      const previous = await client.execute({
        sql: 'SELECT generation_error FROM sessions WHERE instance_id = ?',
        args: [meta.instanceId],
      });
      const raw = previous.rows[0]?.generation_error;
      const old = parseGenerationError(raw);
      // Termination is an escalation of the same failure, not a new incident.
      const identical =
        old &&
        failure &&
        [
          'category',
          'reason',
          'message',
          'providerId',
          'providerType',
          'modelId',
          'statusCode',
        ].every(
          (key) =>
            old[key as keyof GenerationFailure] ===
            failure[key as keyof GenerationFailure],
        );
      const health: GenerationHealthError | null = failure
        ? {
            ...failure,
            occurrenceCount: identical ? old.occurrenceCount + 1 : 1,
            firstSeenAt: identical ? old.firstSeenAt : now,
            lastSeenAt: now,
          }
        : null;
      const statements: InStatement[] = [];
      if (health)
        statements.push({
          sql: `INSERT INTO sessions (instance_id, session_id, kind, name, parent_instance_id,
        extension_identifier, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (instance_id) DO NOTHING`,
          args: [
            meta.instanceId,
            meta.sessionId,
            meta.kind,
            meta.name,
            meta.parentInstanceId ?? null,
            meta.extensionIdentifier ?? null,
            meta.createdAt,
            now,
          ],
        });
      // A newer occurrence supersedes every unresolved warning for this logical
      // session. Recovery resolves only this instance and its predecessors.
      statements.push({
        sql: `UPDATE sessions SET generation_error = NULL WHERE session_id = ?
        AND (? = 1 OR created_at < ? OR (created_at = ? AND rowid <= COALESCE(
          (SELECT rowid FROM sessions WHERE instance_id = ?), 9223372036854775807)))`,
        args: [
          meta.sessionId,
          health ? 1 : 0,
          meta.createdAt,
          meta.createdAt,
          meta.instanceId,
        ],
      });
      if (health)
        statements.push({
          sql: 'UPDATE sessions SET generation_error = ?, updated_at = ? WHERE instance_id = ?',
          args: [JSON.stringify(health), now, meta.instanceId],
        });
      await client.batch(statements, 'write');
      if (health) recorder.inserted = true;
      this.resolveWrite('generation_health');
    } catch (error) {
      this.deps.logger.error(
        { error, instanceId: recorder.instanceId },
        'Failed to update session generation health',
      );
      this.reportWriteFailure('generation_health', error);
    }
  }

  async runEnd(recorder: RecorderState, reason: string): Promise<void> {
    // Always run a final sync to capture changes after the last schedule.
    const getMessages = recorder.lastGetter;
    recorder.pending = null;
    this.liveRecorders.delete(recorder.instanceId);
    if (getMessages) {
      await this.syncRecorder(recorder, getMessages, { fullPass: true });
      // A failed sync leaves its getter pending. Later schedules are ignored
      // after `end()`, so retry once before the end marker is written.
      const retry = recorder.pending;
      recorder.pending = null;
      if (retry) await this.syncRecorder(recorder, retry, { fullPass: true });
    }
    const client = this.client;
    if (!client || !recorder.inserted) return;
    try {
      await client.execute({
        sql: `UPDATE sessions SET ended_at = ?, end_reason = ? WHERE instance_id = ?`,
        args: [this.nowIso(), reason, recorder.instanceId],
      });
    } catch (error) {
      this.deps.logger.error(
        { error, instanceId: recorder.instanceId },
        'Failed to mark session history as ended',
      );
      this.reportWriteFailure('end', error);
      return;
    }
    this.resolveWrite('end');
    await this.runEnforcement();
  }

  /** Returns `true` when a write was committed. Never throws. */
  private async syncRecorder(
    recorder: RecorderState,
    getMessages: () => readonly ExtendedUIMessage[],
    options: { fullPass?: boolean } = {},
  ): Promise<boolean> {
    const client = this.client;
    if (!client) return false;
    try {
      const snapshot = [...getMessages()];
      const written = await this.writeSnapshot(
        client,
        recorder,
        snapshot,
        options,
      );
      if (written) this.resolveWrite('sync');
      return written;
    } catch (error) {
      // Keep the getter so the next sync retries the whole diff.
      recorder.pending ??= getMessages;
      this.deps.logger.error(
        { error, instanceId: recorder.instanceId },
        'Session history sync failed',
      );
      this.reportWriteFailure('sync', error);
      return false;
    }
  }

  private async writeSnapshot(
    client: Client,
    recorder: RecorderState,
    snapshot: readonly ExtendedUIMessage[],
    options: { fullPass?: boolean } = {},
  ): Promise<boolean> {
    if (snapshot.length === 0 && !recorder.inserted) return false;

    const now = this.nowIso();
    const { meta } = recorder;
    const statements: InStatement[] = [];
    let changed = !recorder.inserted;
    if (!recorder.inserted) {
      statements.push({
        sql: `INSERT INTO sessions (
                instance_id, session_id, kind, name, parent_instance_id,
                extension_identifier, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (instance_id) DO NOTHING`,
        args: [
          meta.instanceId,
          meta.sessionId,
          meta.kind,
          meta.name,
          meta.parentInstanceId ?? null,
          meta.extensionIdentifier ?? null,
          meta.createdAt,
          now,
        ],
      });
    }

    // Addressing is by message ID. `ord` must follow window order for
    // non-checkpoint rows, so restore reproduces the window: new messages
    // take the next `ord`, and known messages that now follow a newer one
    // (a mid-window insert) move to a fresh `ord`. Checkpoint headers keep
    // their `ord` and are excluded from the order check. Rows evicted by the
    // size cap stay known, so updates to them affect nothing and they are
    // never restored.
    const interned = new Set<string>();
    const nextEntries = new Map<string, RecordedEntry>();
    const touched = new Set<string>([meta.instanceId]);
    const removedByInstance = new Map<string, number>();
    let nextOrd = await this.peekOrd(client, meta.sessionId);
    let lastOrd = -1;
    let messageCount = recorder.messageCount;
    const fullPass =
      options.fullPass ||
      recorder.syncsSinceFullPass + 1 >= FULL_PASS_SYNC_INTERVAL;
    const hashed: [ExtendedUIMessage, { hash: string; revision: number }][] =
      [];
    for (let index = 0; index < snapshot.length; index++) {
      const message = snapshot[index]!;
      if (nextEntries.has(message.id)) continue;
      const previous = recorder.entries.get(message.id);
      const revision = messageRevision(message);
      // The latest message is where in-place updates concentrate (tool
      // results, annotations), so it is always hashed.
      const memo =
        fullPass || index === snapshot.length - 1
          ? undefined
          : recorder.written.get(message);
      if (
        memo &&
        previous &&
        memo.hash === previous.hash &&
        memo.revision === revision
      ) {
        if (previous.isCheckpoint) {
          nextEntries.set(message.id, { ...previous, seen: true });
          continue;
        }
        if (previous.ord > lastOrd) {
          lastOrd = previous.ord;
          nextEntries.set(message.id, previous);
          continue;
        }
      }
      const logicalContent = JSON.stringify(message);
      const hash = hashContent(logicalContent);
      const bytes = Buffer.byteLength(logicalContent, 'utf8');
      hashed.push([message, { hash, revision }]);
      // Reordered unchanged messages are rewritten too. Budgets/revisions stay logical.
      const unchanged =
        previous?.hash === hash &&
        (previous.isCheckpoint || previous.ord > lastOrd);
      const content = unchanged
        ? logicalContent
        : encodeSnapshots(logicalContent, statements, interned);
      if (previous?.isCheckpoint) {
        nextEntries.set(message.id, { ...previous, hash, seen: true });
        if (previous.hash === hash) continue;
        changed = true;
        touched.add(previous.instanceId);
        statements.push({
          sql: `UPDATE messages SET role = ?, content = ?, byte_size = ?, persisted_at = ?, content_revision = ?
                WHERE session_id = ? AND ord = ?`,
          args: [
            message.role,
            content,
            bytes,
            now,
            hash,
            meta.sessionId,
            previous.ord,
          ],
        });
        continue;
      }
      if (previous && previous.ord > lastOrd) {
        lastOrd = previous.ord;
        nextEntries.set(message.id, { ...previous, hash });
        if (previous.hash === hash) continue;
        changed = true;
        touched.add(previous.instanceId);
        statements.push({
          sql: `UPDATE messages SET role = ?, content = ?, byte_size = ?, persisted_at = ?, content_revision = ?
                WHERE session_id = ? AND ord = ?`,
          args: [
            message.role,
            content,
            bytes,
            now,
            hash,
            meta.sessionId,
            previous.ord,
          ],
        });
        continue;
      }
      const ord = nextOrd++;
      lastOrd = ord;
      changed = true;
      if (previous) {
        touched.add(previous.instanceId);
        nextEntries.set(message.id, { ...previous, ord, hash });
        statements.push({
          sql: `UPDATE messages SET ord = ?, role = ?, content = ?, byte_size = ?, persisted_at = ?, content_revision = ?
                WHERE session_id = ? AND ord = ?`,
          args: [
            ord,
            message.role,
            content,
            bytes,
            now,
            hash,
            meta.sessionId,
            previous.ord,
          ],
        });
        continue;
      }
      messageCount++;
      nextEntries.set(message.id, {
        ord,
        hash,
        instanceId: meta.instanceId,
        isCheckpoint: false,
        seen: true,
      });
      statements.push({
        sql: `INSERT INTO messages (
                session_id, ord, instance_id, message_id, role, content,
                byte_size, persisted_at, content_revision
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          meta.sessionId,
          ord,
          meta.instanceId,
          message.id,
          message.role,
          content,
          bytes,
          now,
          hash,
        ],
      });
    }
    const trimmed: string[] = [];
    for (const [id, entry] of recorder.entries) {
      if (nextEntries.has(id)) continue;
      if (recorder.pendingTrimmed.has(id)) {
        trimmed.push(id);
        continue;
      }
      if (entry.isCheckpoint && !entry.seen) {
        nextEntries.set(id, entry);
        continue;
      }
      // Removed from the window without a trim: a rollback.
      changed = true;
      touched.add(entry.instanceId);
      if (entry.instanceId === meta.instanceId) {
        messageCount--;
      } else {
        removedByInstance.set(
          entry.instanceId,
          (removedByInstance.get(entry.instanceId) ?? 0) + 1,
        );
      }
      statements.push({
        sql: 'DELETE FROM messages WHERE session_id = ? AND ord = ?',
        args: [meta.sessionId, entry.ord],
      });
    }
    if (!changed) {
      recorder.entries = nextEntries;
      this.rememberWritten(recorder, hashed, fullPass);
      for (const id of trimmed) recorder.pendingTrimmed.delete(id);
      this.prunePendingTrimmed(recorder);
      return false;
    }

    statements.push(
      ...this.sessionTotalsStatements(
        meta.instanceId,
        messageCount,
        touched,
        now,
        removedByInstance,
      ),
    );

    statements.push(pruneSnapshots);
    await client.batch(statements, 'write');
    this.nextOrds.set(meta.sessionId, nextOrd);
    recorder.entries = nextEntries;
    this.rememberWritten(recorder, hashed, fullPass);
    recorder.messageCount = messageCount;
    for (const id of trimmed) recorder.pendingTrimmed.delete(id);
    this.prunePendingTrimmed(recorder);
    recorder.inserted = true;
    if (meta.sessionId === 'default') {
      this.notifyActivity();
    }
    return true;
  }

  private rememberWritten(
    recorder: RecorderState,
    hashed: readonly [ExtendedUIMessage, { hash: string; revision: number }][],
    fullPass: boolean,
  ): void {
    for (const [message, memo] of hashed) recorder.written.set(message, memo);
    recorder.syncsSinceFullPass = fullPass
      ? 0
      : recorder.syncsSinceFullPass + 1;
  }

  /** Drop trim announcements for IDs that were never persisted. */
  private prunePendingTrimmed(recorder: RecorderState): void {
    for (const id of recorder.pendingTrimmed) {
      if (!recorder.entries.has(id)) recorder.pendingTrimmed.delete(id);
    }
  }

  private maybeScheduleEnforcement(): void {
    const now = this.deps.now().getTime();
    const wait = this.lastEnforcementAt + ENFORCEMENT_THROTTLE_MS - now;
    if (wait <= 0) {
      this.lastEnforcementAt = now;
      void this.enqueue(() => this.runEnforcement());
      return;
    }
    // Throttled: defer instead of skipping, so a write that crosses the cap
    // is enforced even when the session goes idle afterwards.
    if (this.enforcementTimer) return;
    this.enforcementTimer = setTimeout(() => {
      this.enforcementTimer = null;
      if (!this.started) return;
      void this.enqueue(() => this.runEnforcement());
    }, wait);
    this.enforcementTimer.unref();
  }

  /** Must run on the write queue. Never throws. */
  private async runEnforcement(): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.lastEnforcementAt = this.deps.now().getTime();
    try {
      await this.evict(client);
      this.resolveWrite('enforcement');
    } catch (error) {
      this.deps.logger.error(
        { error },
        'Session history size enforcement failed',
      );
      this.reportWriteFailure('enforcement', error);
    }
  }

  private async evict(client: Client): Promise<void> {
    const maxBytes = resolveSessionHistoryMaxBytes(this.deps.config.get());
    const totalResult = await client.execute(
      'SELECT COALESCE(SUM(byte_size), 0) AS total FROM sessions',
    );
    const initialTotal = toNumber(totalResult.rows[0]?.total);
    if (initialTotal <= maxBytes) return;

    const target = Math.floor(maxBytes * EVICTION_TARGET_RATIO);
    let total = initialTotal;
    let evictedSessions = 0;
    let trimmedMessages = 0;
    // The default session's restorable window (latest checkpoint and its
    // tail) is never evicted, regardless of which instance wrote it. Without
    // a checkpoint nothing is protected, so a single oversized message cannot
    // pin the store above the cap.
    const deletable = await this.deletablePredicate(client);

    // 1. Oldest ended sessions first. Sessions holding protected rows keep
    // those rows and their session row.
    let cursor: { endedAt: string; instanceId: string } | null = null;
    while (total > target) {
      const result: Awaited<ReturnType<Client['execute']>> =
        await client.execute({
          sql: `SELECT instance_id, ended_at FROM sessions
                WHERE ended_at IS NOT NULL
                  AND (? IS NULL OR ended_at > ? OR (ended_at = ? AND instance_id > ?))
                ORDER BY ended_at ASC, instance_id ASC
                LIMIT ?`,
          args: [
            cursor?.endedAt ?? null,
            cursor?.endedAt ?? null,
            cursor?.endedAt ?? null,
            cursor?.instanceId ?? null,
            EVICTION_BATCH_SIZE,
          ],
        });
      if (result.rows.length === 0) break;
      for (const row of result.rows) {
        if (total <= target) break;
        const instanceId = toText(row.instance_id);
        cursor = { endedAt: toText(row.ended_at), instanceId };
        const counts = await client.execute({
          sql: `SELECT
                  COALESCE(SUM(CASE WHEN ${deletable.sql} THEN byte_size END), 0) AS bytes,
                  COUNT(CASE WHEN ${deletable.sql} THEN 1 END) AS removable,
                  COUNT(*) AS rows
                FROM messages WHERE instance_id = ?`,
          args: [...deletable.args, ...deletable.args, instanceId],
        });
        const bytes = toNumber(counts.rows[0]?.bytes);
        const removable = toNumber(counts.rows[0]?.removable);
        const rows = toNumber(counts.rows[0]?.rows);
        if (removable === rows) {
          await client.batch(
            [
              {
                sql: 'DELETE FROM messages WHERE instance_id = ?',
                args: [instanceId],
              },
              {
                sql: 'DELETE FROM sessions WHERE instance_id = ? AND generation_error IS NULL',
                args: [instanceId],
              },
              {
                sql: 'UPDATE sessions SET byte_size = 0, trimmed_message_count = trimmed_message_count + ? WHERE instance_id = ?',
                args: [removable, instanceId],
              },
            ],
            'write',
          );
          evictedSessions++;
        } else if (removable > 0) {
          await client.batch(
            [
              {
                sql: `DELETE FROM messages WHERE instance_id = ? AND ${deletable.sql}`,
                args: [instanceId, ...deletable.args],
              },
              {
                sql: `UPDATE sessions
                      SET trimmed_message_count = trimmed_message_count + ?,
                          byte_size = byte_size - ?
                      WHERE instance_id = ?`,
                args: [removable, bytes, instanceId],
              },
            ],
            'write',
          );
          trimmedMessages += removable;
        }
        total -= bytes;
      }
    }

    // 2. Oldest unprotected messages of live sessions. This can include a
    // session's newest message.
    if (total > target) {
      const live = await client.execute(
        `SELECT instance_id FROM sessions WHERE ended_at IS NULL
         ORDER BY created_at ASC, instance_id ASC`,
      );
      for (const sessionRow of live.rows) {
        if (total <= target) break;
        const instanceId = toText(sessionRow.instance_id);
        while (total > target) {
          const result = await client.execute({
            sql: `SELECT session_id, ord, byte_size FROM messages
                  WHERE instance_id = ? AND ${deletable.sql}
                  ORDER BY ord ASC
                  LIMIT ?`,
            args: [instanceId, ...deletable.args, EVICTION_BATCH_SIZE],
          });
          if (result.rows.length === 0) break;
          const statements: InStatement[] = [];
          let removedBytes = 0;
          let removed = 0;
          for (const row of result.rows) {
            if (total <= target) break;
            const bytes = toNumber(row.byte_size);
            statements.push({
              sql: 'DELETE FROM messages WHERE session_id = ? AND ord = ?',
              args: [toText(row.session_id), toNumber(row.ord)],
            });
            removedBytes += bytes;
            total -= bytes;
            removed++;
          }
          if (removed === 0) break;
          statements.push({
            sql: `UPDATE sessions
                  SET trimmed_message_count = trimmed_message_count + ?,
                      byte_size = byte_size - ?
                  WHERE instance_id = ?`,
            args: [removed, removedBytes, instanceId],
          });
          await client.batch(statements, 'write');
          trimmedMessages += removed;
        }
      }
    }

    // `execute` steps the pragma once and frees a single page;
    // `executeMultiple` runs it to completion.
    await client.execute(pruneSnapshots);
    await client.executeMultiple('PRAGMA incremental_vacuum;');
    this.notifyActivity();
    this.deps.logger.info(
      {
        maxBytes,
        bytesBefore: initialTotal,
        bytesAfter: total,
        evictedSessions,
        trimmedMessages,
      },
      'Session history size cap enforced',
    );
  }

  /**
   * SQL predicate (over `messages` columns) matching rows outside the
   * protected default-session window.
   */
  private async deletablePredicate(
    client: Client,
  ): Promise<{ sql: string; args: (string | number)[] }> {
    const checkpoint = await this.latestCheckpoint(
      client,
      PROTECTED_SESSION_ID,
    );
    if (!checkpoint) return { sql: '1 = 1', args: [] };
    return {
      sql: `NOT (session_id = ? AND (ord = ? OR (ord > ? AND is_checkpoint = 0)))`,
      args: [PROTECTED_SESSION_ID, checkpoint.ord, checkpoint.coversThroughOrd],
    };
  }

  private async latestCheckpoint(
    client: Client,
    sessionId: string,
  ): Promise<
    | {
        ord: number;
        coversThroughOrd: number;
        instanceId: string;
        content: string;
      }
    | undefined
  > {
    const result = await client.execute({
      sql: `SELECT ord, covers_through_ord, instance_id, content FROM messages
            WHERE session_id = ? AND is_checkpoint = 1
            ORDER BY ord DESC
            LIMIT 1`,
      args: [sessionId],
    });
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      ord: toNumber(row.ord),
      coversThroughOrd: toNumber(row.covers_through_ord),
      instanceId: toText(row.instance_id),
      content: toText(row.content),
    };
  }

  loadWindow(
    sessionId: string,
    query: SessionHistoryWindowQuery,
  ): Promise<SessionHistoryWindow> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      const checkpoint = await this.latestCheckpoint(client, sessionId);
      if (checkpoint) {
        const tail = await client.execute({
          sql: `SELECT ord, instance_id, content FROM messages
                WHERE session_id = ? AND is_checkpoint = 0 AND ord > ?
                ORDER BY ord ASC`,
          args: [sessionId, checkpoint.coversThroughOrd],
        });
        const tailEntries: SessionHistoryWindowEntry[] = [];
        // Hydration can issue snapshot queries. Keep startup fan-out bounded.
        for (const row of tail.rows) {
          tailEntries.push(
            await toWindowEntry(
              client,
              toNumber(row.ord),
              toText(row.instance_id),
              toText(row.content),
              false,
            ),
          );
        }
        return {
          hasCheckpoint: true,
          entries: [
            await toWindowEntry(
              client,
              checkpoint.ord,
              checkpoint.instanceId,
              checkpoint.content,
              true,
            ),
            ...tailEntries,
          ],
        };
      }
      // No checkpoint: newest messages within the byte budget, starting at
      // a user message so the window never opens mid-step.
      const entries: SessionHistoryWindowEntry[] = [];
      let bytes = 0;
      let beforeOrd: number | null = null;
      let exhausted = false;
      while (!exhausted) {
        const page: Awaited<ReturnType<Client['execute']>> =
          await client.execute({
            sql: `SELECT ord, instance_id, content, byte_size FROM messages
                  WHERE session_id = ? AND is_checkpoint = 0
                    AND (? IS NULL OR ord < ?)
                  ORDER BY ord DESC
                  LIMIT ?`,
            args: [sessionId, beforeOrd, beforeOrd, EVICTION_BATCH_SIZE],
          });
        if (page.rows.length === 0) break;
        for (const row of page.rows) {
          const size = toNumber(row.byte_size);
          if (bytes + size > query.fallbackMaxBytes) {
            exhausted = true;
            break;
          }
          bytes += size;
          beforeOrd = toNumber(row.ord);
          entries.push(
            await toWindowEntry(
              client,
              beforeOrd,
              toText(row.instance_id),
              toText(row.content),
              false,
            ),
          );
        }
        if (page.rows.length < EVICTION_BATCH_SIZE) break;
      }
      entries.reverse();
      const firstUser = entries.findIndex(
        (entry) => entry.message.role === 'user',
      );
      return {
        hasCheckpoint: false,
        entries: firstUser < 0 ? [] : entries.slice(firstUser),
      };
    });
  }

  async listSessions(
    query: SessionHistoryListQuery,
  ): Promise<SessionHistoryListPage> {
    const client = this.requireClient();
    const conditions: string[] = [];
    const args: (string | number)[] = [];
    if (query.kind) {
      conditions.push('kind = ?');
      args.push(query.kind);
    }
    if (query.parentInstanceId) {
      conditions.push('parent_instance_id = ?');
      args.push(query.parentInstanceId);
    }
    if (query.live !== undefined) {
      conditions.push(query.live ? 'ended_at IS NULL' : 'ended_at IS NOT NULL');
    }
    if (query.cursor) {
      const [createdAt, instanceId] = decodeListCursor(query.cursor);
      conditions.push(
        '(created_at < ? OR (created_at = ? AND instance_id < ?))',
      );
      args.push(createdAt, createdAt, instanceId);
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await client.execute({
      sql: `SELECT * FROM sessions ${where}
            ORDER BY created_at DESC, instance_id DESC
            LIMIT ?`,
      args: [...args, query.limit + 1],
    });
    const hasMore = result.rows.length > query.limit;
    const sessions = result.rows.slice(0, query.limit).map(toSessionRecord);
    const last = sessions.at(-1);
    return {
      sessions,
      hasMore,
      nextCursor:
        hasMore && last
          ? encodeListCursor(last.createdAt, last.instanceId)
          : null,
    };
  }

  async getSession(
    instanceId: string,
  ): Promise<SessionHistoryRecord | undefined> {
    const client = this.requireClient();
    const result = await client.execute({
      sql: 'SELECT * FROM sessions WHERE instance_id = ?',
      args: [instanceId],
    });
    const row = result.rows[0];
    return row ? toSessionRecord(row) : undefined;
  }

  async getMessages(
    instanceId: string,
    query: SessionHistoryMessagesQuery,
  ): Promise<SessionHistoryMessagesPage | undefined> {
    return this.enqueueResult(async () => {
      const session = await this.getSession(instanceId);
      if (!session) return undefined;
      const client = this.requireClient();
      const result = await client.execute({
        sql: `SELECT ord, content, persisted_at FROM messages
            WHERE instance_id = ? AND (? IS NULL OR ord < ?)
            ORDER BY ord DESC
            LIMIT ?`,
        args: [
          instanceId,
          query.beforeSeq ?? null,
          query.beforeSeq ?? null,
          query.limit + 1,
        ],
      });
      const hasMore = result.rows.length > query.limit;
      const messages: SessionHistoryMessage[] = await Promise.all(
        result.rows
          .slice(0, query.limit)
          .reverse()
          .map(async (row) => ({
            seq: toNumber(row.ord),
            persistedAt: toText(row.persisted_at),
            message: await decodeSnapshots(client, toText(row.content)),
          })),
      );
      return {
        messages,
        hasMore,
        nextCursor: hasMore ? (messages[0]?.seq ?? null) : null,
        trimmedMessageCount: session.trimmedMessageCount,
      };
    });
  }

  recordInputProjectionFetch(revision: string, reason: string): Promise<void> {
    return this.enqueueResult(async () => {
      const tx = await this.requireClient().transaction('write');
      try {
        const result = await tx.execute({
          sql: 'SELECT count, reasons FROM input_projection_feedback WHERE revision = ?',
          args: [revision],
        });
        const row = result.rows[0];
        const count = (row ? toNumber(row.count) : 0) + 1;
        const reasons = [
          ...(row ? (JSON.parse(toText(row.reasons)) as string[]) : []),
          reason,
        ];
        await tx.execute({
          sql: 'INSERT INTO input_projection_feedback(revision, count, reasons) VALUES (?, ?, ?) ON CONFLICT(revision) DO UPDATE SET count = excluded.count, reasons = excluded.reasons',
          args: [
            revision,
            count,
            JSON.stringify(count % 10 === 0 ? [] : reasons),
          ],
        });
        if (count % 10 === 0)
          await tx.execute({
            sql: 'INSERT INTO input_projection_reviews(revision, batch, reasons) VALUES (?, ?, ?)',
            args: [revision, count / 10, JSON.stringify(reasons)],
          });
        // Bound queued feedback even when no helper/inference boundary runs.
        await tx.execute(
          'DELETE FROM input_projection_reviews WHERE completed = 1 OR rowid NOT IN (SELECT rowid FROM input_projection_reviews ORDER BY rowid DESC LIMIT 256)',
        );
        await tx.execute({
          sql: 'DELETE FROM input_projection_feedback WHERE revision NOT IN (SELECT revision FROM input_projection_bindings) AND revision NOT IN (SELECT revision FROM input_projection_reviews WHERE completed = 0) AND revision <> ?',
          args: [revision],
        });
        await tx.commit();
      } finally {
        await tx.close();
      }
    });
  }
  pendingInputProjectionReviews(): Promise<InputProjectionReview[]> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      await client.execute(
        'DELETE FROM input_projection_reviews WHERE completed = 1',
      );
      await client.execute(
        `DELETE FROM input_projection_reviews WHERE rowid NOT IN (SELECT rowid FROM input_projection_reviews ORDER BY rowid DESC LIMIT 256)`,
      );
      await client.execute(
        `DELETE FROM input_projection_feedback WHERE revision NOT IN (SELECT revision FROM input_projection_bindings) AND revision NOT IN (SELECT revision FROM input_projection_reviews WHERE completed = 0)`,
      );
      const result = await client.execute({
        sql: 'SELECT r.revision, r.batch, r.reasons, p.family, p.shape, p.body FROM input_projection_reviews r LEFT JOIN input_projection_plans p ON p.revision = r.revision WHERE r.completed = 0 AND r.retry_after <= ? ORDER BY r.rowid LIMIT 2',
        args: [this.nowIso()],
      });
      return result.rows.map((row) => ({
        revision: toText(row.revision),
        batch: toNumber(row.batch),
        reasons: JSON.parse(toText(row.reasons)) as string[],
        plan: row.body
          ? {
              revision: toText(row.revision),
              family: toText(row.family),
              shape: toText(row.shape),
              body: toText(row.body),
            }
          : undefined,
      }));
    });
  }
  deferInputProjectionReview(review: InputProjectionReview): Promise<void> {
    return this.enqueueResult(async () => {
      await this.requireClient().execute({
        sql: `UPDATE input_projection_reviews SET attempts = attempts + 1, retry_after = ?, completed = CASE WHEN attempts >= 4 THEN 1 ELSE 0 END, reasons = CASE WHEN attempts >= 4 THEN '[]' ELSE reasons END WHERE revision = ? AND batch = ?`,
        args: [
          new Date(this.deps.now().getTime() + 60_000).toISOString(),
          review.revision,
          review.batch,
        ],
      });
    });
  }
  completeInputProjectionReview(
    review: InputProjectionReview,
    replacement?: InputProjectionPlanRecord,
  ): Promise<void> {
    return this.enqueueResult(async () => {
      const tx = await this.requireClient().transaction('write');
      try {
        // Compare-and-swap: delayed reviews must not overwrite a newer learned revision.
        if (replacement)
          await tx.execute({
            sql: `INSERT OR IGNORE INTO input_projection_plans(revision, family, shape, body, created_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT revision FROM input_projection_plans WHERE family = ? AND shape = ? ORDER BY created_at DESC, rowid DESC LIMIT 1) = ?`,
            args: [
              replacement.revision,
              replacement.family,
              replacement.shape,
              replacement.body,
              this.nowIso(),
              replacement.family,
              replacement.shape,
              review.revision,
            ],
          });
        await tx.execute({
          sql: 'UPDATE input_projection_reviews SET completed = 1, reasons = ? WHERE revision = ? AND batch = ?',
          args: ['[]', review.revision, review.batch],
        });
        await tx.commit();
      } finally {
        await tx.close();
      }
    });
  }
  saveInputProjectionPlan(
    plan: InputProjectionPlanRecord,
  ): Promise<InputProjectionPlanRecord> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      await client.execute({
        sql: 'INSERT OR IGNORE INTO input_projection_plans(revision, family, shape, body, created_at) VALUES (?, ?, ?, ?, ?)',
        args: [
          plan.revision,
          plan.family,
          plan.shape,
          plan.body,
          this.nowIso(),
        ],
      });
      // Bound reusable unreferenced definitions; live bindings always pin revisions.
      await client.execute({
        sql: `DELETE FROM input_projection_plans WHERE revision IN (
          SELECT p.revision FROM input_projection_plans p
          WHERE NOT EXISTS (SELECT 1 FROM input_projection_bindings b WHERE b.revision = p.revision)
          AND NOT EXISTS (SELECT 1 FROM input_projection_feedback f WHERE f.revision = p.revision)
          AND NOT EXISTS (SELECT 1 FROM input_projection_reviews r WHERE r.revision = p.revision AND r.completed = 0)
          ORDER BY (p.revision = ?) DESC, p.created_at DESC, p.rowid DESC LIMIT -1 OFFSET 2048
        )`,
        args: [plan.revision],
      });
      const result = await client.execute({
        sql: 'SELECT revision, family, shape, body FROM input_projection_plans WHERE revision = ?',
        args: [plan.revision],
      });
      const row = result.rows[0];
      if (!row) throw new Error('Projection plan collision');
      return {
        revision: toText(row.revision),
        family: toText(row.family),
        shape: toText(row.shape),
        body: toText(row.body),
      };
    });
  }
  findInputProjectionPlan(
    family: string,
    shape: string,
  ): Promise<InputProjectionPlanRecord | undefined> {
    return this.enqueueResult(async () => {
      const result = await this.requireClient().execute({
        sql: 'SELECT revision, family, shape, body FROM input_projection_plans WHERE family = ? AND shape = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        args: [family, shape],
      });
      const row = result.rows[0];
      return row
        ? {
            revision: toText(row.revision),
            family: toText(row.family),
            shape: toText(row.shape),
            body: toText(row.body),
          }
        : undefined;
    });
  }
  bindInputProjection(
    binding: InputProjectionBinding,
  ): Promise<InputProjectionBinding | undefined> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      const source = await client.execute({
        sql: 'SELECT ord, content FROM messages WHERE session_id = ? AND message_id = ? LIMIT 1',
        args: [binding.sessionId, binding.messageId],
      });
      const row = source.rows[0];
      if (!row) return undefined;
      const message = await decodeSnapshots(client, toText(row.content));
      const part = message.parts[binding.part];
      if (
        part?.type !== 'data-context' ||
        createHash('sha256').update(JSON.stringify(part.data)).digest('hex') !==
          binding.contextHash
      )
        return undefined;
      if (!/^[a-z0-9]{8}$/.test(binding.reference))
        throw new Error('Invalid projection reference');
      await client.execute({
        sql: 'INSERT OR IGNORE INTO input_projection_bindings(reference, session_id, ord, part, context_hash, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        args: [
          binding.reference,
          binding.sessionId,
          toNumber(row.ord),
          binding.part,
          binding.contextHash,
          binding.revision,
          this.nowIso(),
        ],
      });
      const stored = await client.execute({
        sql: 'SELECT reference, context_hash, revision FROM input_projection_bindings WHERE session_id = ? AND ord = ? AND part = ?',
        args: [binding.sessionId, toNumber(row.ord), binding.part],
      });
      const bound = stored.rows[0];
      return bound
        ? {
            ...binding,
            reference: toText(bound.reference),
            contextHash: toText(bound.context_hash),
            revision: toText(bound.revision),
          }
        : undefined;
    });
  }
  readInputProjection(
    sessionId: string,
    reference: string,
  ): ReturnType<SessionHistory['readInputProjection']> {
    return this.enqueueResult(async () => {
      const client = this.requireClient();
      const result = await client.execute({
        sql: 'SELECT b.*, m.message_id, m.content, p.body, p.family, p.shape FROM input_projection_bindings b JOIN messages m ON m.session_id = b.session_id AND m.ord = b.ord LEFT JOIN input_projection_plans p ON p.revision = b.revision WHERE b.session_id = ? AND b.reference = ?',
        args: [sessionId, reference],
      });
      const row = result.rows[0];
      if (!row) return undefined;
      const message = await decodeSnapshots(client, toText(row.content));
      const part = message.parts[toNumber(row.part)];
      if (
        part?.type !== 'data-context' ||
        createHash('sha256').update(JSON.stringify(part.data)).digest('hex') !==
          toText(row.context_hash)
      )
        throw new Error('Projection source mismatch');
      const revision = toText(row.revision);
      return {
        context: part.data,
        binding: {
          reference,
          sessionId,
          messageId: toText(row.message_id),
          part: toNumber(row.part),
          contextHash: toText(row.context_hash),
          revision,
        },
        plan: row.body
          ? {
              revision,
              family: toText(row.family),
              shape: toText(row.shape),
              body: toText(row.body),
            }
          : undefined,
      };
    });
  }

  private requireClient(): Client {
    if (!this.client) throw new Error('SessionHistory is not started');
    return this.client;
  }

  private nowIso(): string {
    return this.deps.now().toISOString();
  }
}

function hashContent(content: string): string {
  return createHash('sha1').update(content).digest('base64');
}

async function toWindowEntry(
  client: Client,
  ord: number,
  instanceId: string,
  content: string,
  isCheckpoint: boolean,
): Promise<SessionHistoryWindowEntry> {
  const message = await decodeSnapshots(client, content);
  return {
    message,
    ord,
    instanceId,
    isCheckpoint,
    hash: hashContent(JSON.stringify(message)),
  };
}

function encodeListCursor(createdAt: string, instanceId: string): string {
  return Buffer.from(JSON.stringify([createdAt, instanceId]), 'utf8').toString(
    'base64url',
  );
}

function decodeListCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string'
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // Fall through to the typed error.
  }
  throw new InvalidSessionHistoryCursorError();
}

function toSessionRecord(row: Row): SessionHistoryRecord {
  const endedAt = toNullableText(row.ended_at);
  return {
    generationError: parseGenerationError(row.generation_error),
    instanceId: toText(row.instance_id),
    sessionId: toText(row.session_id),
    kind: toSessionKind(toText(row.kind)),
    name: toText(row.name),
    parentInstanceId: toNullableText(row.parent_instance_id),
    extensionIdentifier: toNullableText(row.extension_identifier),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
    endedAt,
    endReason: toNullableText(row.end_reason),
    live: endedAt === null,
    messageCount: toNumber(row.message_count),
    trimmedMessageCount: toNumber(row.trimmed_message_count),
    byteSize: toNumber(row.byte_size),
  };
}

function toSessionKind(value: string): SessionKind {
  const kind = SESSION_KINDS.find((candidate) => candidate === value);
  if (!kind) throw new Error(`Unknown session kind in history store: ${value}`);
  return kind;
}

/** Row cells; `undefined` under `noUncheckedIndexedAccess`. */
type Cell = Row[string] | undefined;

function parseGenerationError(value: Cell): GenerationHealthError | null {
  if (typeof value !== 'string') return null;
  try {
    const result = GenerationHealthErrorSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function toText(value: Cell): string {
  return value === null || value === undefined ? '' : String(value);
}

function toNullableText(value: Cell): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toNumber(value: Cell): number {
  return typeof value === 'number' || typeof value === 'bigint'
    ? Number(value)
    : Number(value ?? 0);
}

export function createSessionHistory(
  deps: SessionHistoryDependencies,
): SessionHistory {
  return new SessionHistoryModule({
    logger: deps.logging.child({
      name: 'session-history',
      bindings: { module: 'session-history' },
    }),
    dataDirectory: deps.dataDirectory,
    config: deps.config,
    issues: deps.issues,
    now: deps.now ?? (() => new Date()),
  });
}
