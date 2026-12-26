import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { ToolSet } from 'ai';
import { z } from 'zod';

import {
  type ActivityHistory,
  type ActivityPage,
  activityMessageId,
  activityOrdinal,
} from '@/activity-history';
import { createContextCompactionExt } from '@/session/chat/extensions/context-compaction';
import {
  type DataPartTransformers,
  type Extension,
  type ExtensionDeps,
  type ExtensionFactory,
  isDataPartOf,
  type ResolvedModel,
} from '@/session/chat/extensions/extension-api';
import {
  createLearningState,
  importLegacySkills,
  LEARNING_SKILL_NAMESPACE,
} from '@/session/chat/extensions/learning';
import type { LoadingSkills } from '@/session/chat/extensions/memory/loading';
import {
  createMemoryLoader,
  ENTITY_PREFIX,
  type MemoryLoader,
} from '@/session/chat/extensions/memory/loading';
import type { MemoryRecall } from '@/session/chat/extensions/memory/recall';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import {
  field,
  inline,
  joinDataBlocks,
  LINES_FORMAT_PROMPT,
  RECORD_SEPARATOR,
  renderDataRecord,
  renderFittedMessage,
} from '@/session/chat/utils/history-view';
import { SessionInboxUrgency } from '@/session/inbox';
import type { ChildSessionHandle } from '@/session/types';
import type { SkillRegistry } from '@/skills';

import { alwaysLoaded } from '../loading/types';
import memoryPrompt from '../system-prompt-part.md';
import { childToolsExtension, settleChild } from './child-tools';
import { type Consolidator, createConsolidator } from './consolidator';
import {
  createEntityStore,
  type EntityStore,
  knownTags,
  renderKnownTags,
  SELF_ENTITY_ID,
} from './entities';
import intentionalPrompt from './intentional-prompt.md';
import { createWriterState, type WriterState } from './state';
import prompt from './system-prompt.md';
import {
  createWriterTools,
  entityReadResult,
  maskSecrets,
  skillReadResult,
} from './tools';
import { writerDetailView, writerView } from './view';

// Enabling memory on an existing bot must not replay its whole history on the user's budget.
const FIRST_RUN_MAX_AGE_MS = 21 * 24 * 60 * 60_000;
const FIRST_RUN_MAX_MESSAGES = 3_000;
// New history per chunk; the fixed prompt and tools dominate smaller chunks.
const CHUNK_CHARACTERS = 60_000;
// Pre-opened memory is a shortcut, not a second history budget.
const OPENED_MEMORY_CHARACTERS = 30_000;
const SKILL_FILE = /^skills\/(.+)\/SKILL\.md$/;
const LEARNING_CONTEXT_CHARACTERS = 30_000;
const LEARNING_CONTEXT_MESSAGES = 12;
const LEARNING_DETAIL_CHARACTERS = 240_000;
const MAX_LEARNING_JOBS = 8;
const MAX_LEARNING_RESULTS = 20;
const MAX_LEARNING_OPERATIONS = 40;
const LEARNING_TIMEOUT_MS = 120_000;
const LEARNING_MAX_STEPS = 12;
const LEARNING_MAX_TOOL_CALLS = 40;

type SourceSnapshot = Pick<
  ActivityPage,
  'text' | 'startedAt' | 'platforms' | 'truncated' | 'role'
> & { detail?: { text: string; truncated: boolean } };
interface LearningJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  brief: string;
  context: string;
  contextTruncated: boolean;
  sources: Map<string, SourceSnapshot>;
  operations: { tool: string; result: string }[];
  omittedOperations: number;
  report?: string;
}

const learnSchema = z.object({
  brief: z
    .string()
    .trim()
    .min(1)
    .max(8_000)
    .describe(
      'What to retain or correct, why it matters, and supporting evidence. Include concise conclusions, procedures and verification results; distinguish researched from tested. Recent context is attached automatically. Request learning in a later step after observing tool results, not alongside the tool producing the evidence. No secrets or private reasoning required.',
    ),
});

/**
 * Memory currently loaded into the host session: the newest `loadedMemories`
 * map (entities and skills) plus the sections opened via `readMemorySection`.
 */
export function loadedMemoryTargets(history: readonly ExtendedUIMessage[]): {
  entities: Map<string, Set<string>>;
  skills: string[];
} {
  let loaded: Record<string, unknown> | undefined;
  let sections: Record<string, unknown> | undefined;
  for (const message of history)
    for (const part of message.parts) {
      const data = (part as { data?: unknown }).data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      if (isDataPartOf('loadedMemories', part))
        loaded = data as Record<string, unknown>;
      else if (isDataPartOf('loadedMemorySections', part))
        sections = data as Record<string, unknown>;
    }
  const entities = new Map<string, Set<string>>();
  const skills: string[] = [];
  for (const filename of Object.keys(loaded ?? {}).sort()) {
    if (filename.startsWith(ENTITY_PREFIX) && filename.endsWith('.md'))
      entities.set(filename.slice(ENTITY_PREFIX.length, -3), new Set());
    else {
      const skill = SKILL_FILE.exec(filename)?.[1];
      if (skill && !skill.includes('/references/')) skills.push(skill);
    }
  }
  for (const key of Object.keys(sections ?? {})) {
    let filename: unknown;
    let section: unknown;
    try {
      [filename, section] = JSON.parse(key) as unknown[];
    } catch {
      continue;
    }
    if (
      typeof filename !== 'string' ||
      typeof section !== 'string' ||
      !filename.startsWith(ENTITY_PREFIX) ||
      !filename.endsWith('.md')
    )
      continue;
    const id = filename.slice(ENTITY_PREFIX.length, -3);
    const opened = entities.get(id) ?? new Set<string>();
    opened.add(section);
    entities.set(id, opened);
  }
  return { entities, skills };
}

/** Starting cursor for a first activation: only the newest 21 days, at most 3,000 messages. */
export function firstRunStart(
  sources: readonly { id: string; persistedAt: string }[],
  now: number,
): { cursor: string | null; skipped: number } {
  const capped = Math.max(0, sources.length - FIRST_RUN_MAX_MESSAGES);
  const index = sources.findIndex(
    (source, position) =>
      position >= capped &&
      Date.parse(source.persistedAt) >= now - FIRST_RUN_MAX_AGE_MS,
  );
  const start = index === -1 ? sources.length : index;
  return { cursor: sources[start - 1]?.id ?? null, skipped: start };
}

export interface MemoryWriterExtOptions {
  entities?: EntityStore;
  activities: ActivityHistory;
  recall?: Pick<MemoryRecall, 'attachSource'>;
  skillReader: Pick<
    SkillRegistry,
    'list' | 'get' | 'readReference' | 'addDeletionGuard'
  >;
  legacyLearningDirectory: string;
  /** Default-session opt-in; child writers never inherit automatic loading. */
  loadingSkills?: LoadingSkills;
  /** Bot's configured name, read per chunk. */
  selfName?: () => string | undefined;
}

/**
 * Every annotation the memory loader stages must be listed here; core rejects
 * unowned annotations. `materializeMemories` renders them before these run.
 */
export const MEMORY_DATA_PART_TRANSFORMERS = {
  availableSkills: () => [],
  activeSkills: () => [],
  loadedMemories: () => [],
  loadedMemorySections: () => [],
  memoryLoadingStatus: () => [],
  memoryUpdates: () => [],
} satisfies DataPartTransformers;

class MemoryWriterExtension implements Extension {
  getSystemPromptPart(): string {
    return memoryPrompt;
  }

  private closed = false;
  private ready = false;
  private child: ChildSessionHandle | undefined;
  private tools: ToolSet = {};
  private abort: AbortController | undefined;
  private work = Promise.resolve();
  private running = false;
  private wakePending = false;
  private removeDeletionGuard: (() => void) | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private childCompleted = false;
  private readonly dataDirectory: string;
  private readonly state: WriterState;
  private readonly consolidator: Consolidator;
  private readonly entities: EntityStore;
  private readonly loader: MemoryLoader | undefined;
  private detachRecallSource: (() => void) | undefined;
  private readonly learningJobs = new Map<string, LearningJob>();
  private readonly learningQueue: LearningJob[] = [];
  private reviewAttempted = false;

  readonly dataPartTransformers = MEMORY_DATA_PART_TRANSFORMERS;

  constructor(
    private readonly deps: ExtensionDeps,
    private readonly options: MemoryWriterExtOptions,
  ) {
    this.dataDirectory = deps.getDataDir(true);
    this.state = createWriterState(this.dataDirectory);
    this.entities =
      options.entities ??
      createEntityStore(join(this.dataDirectory, 'entities'));
    this.consolidator = createConsolidator({
      deps,
      entities: this.entities,
      activities: options.activities,
      skillReader: options.skillReader,
      selfName: options.selfName,
    });
    if (options.loadingSkills) {
      this.loader = createMemoryLoader({
        // Self stays readable even when the background writer is paused.
        entities: this.entities,
        skills: options.loadingSkills,
        logger: deps.logger,
      });
    }
  }

  // Memory is not worth an outage: bad notes or a failed import pause the
  // writer instead of failing the session start.
  async onStart(): Promise<void> {
    if (this.ready || this.closed) return;
    try {
      await this.startWriter();
    } catch (error) {
      this.deps.logger.error(
        { error },
        'Memory writer failed to start; paused until next start',
      );
    }
  }

  private async startWriter(): Promise<void> {
    if (!this.deps.skills)
      throw new Error('Memory writer requires the learning namespace');
    await this.state.start();
    await this.entities.start();
    await this.consolidator.start();
    const legacy = createLearningState(this.options.legacyLearningDirectory);
    await legacy.start();
    // LEGACY(skill-registry): preserve pre-0.28 learned skills before allowing new writes.
    const imported = await importLegacySkills({
      legacyRoot: join(this.options.legacyLearningDirectory, 'skills'),
      state: legacy,
      skills: this.deps.skills,
      logger: this.deps.logger,
    });
    if (imported.failed)
      throw new Error('Legacy skill import failed; memory writer paused');
    this.removeDeletionGuard = this.options.skillReader.addDeletionGuard(
      (id) => {
        const references = this.entities
          .list()
          .filter((entity) =>
            entity.frontmatter.RelatedTo.some(
              ({ target }) => target.kind === 'skill' && target.id === id,
            ),
          )
          .map((entity) => entity.id);
        if (references.length)
          throw new Error(
            `Cannot delete skill "${id}": referenced by entities ${references.join(', ')}`,
          );
      },
    );
    const brokenReferences = this.brokenReferences();
    if (brokenReferences.length)
      this.deps.logger.warn(
        { brokenReferences },
        'Memory contains broken references; stop the bot before repairing files',
      );
    this.ready = true;
    this.detachRecallSource = this.options.recall?.attachSource({
      snapshot: async () => {
        if (!this.ready || this.closed)
          throw new Error('Memory source unavailable');
        return this.entities.snapshot();
      },
      getHistory: () => this.deps.getHistory(),
    });
    this.wake();
  }

  prepareHistoryAnnotations(
    history: readonly ExtendedUIMessage[],
    model: ResolvedModel,
    signal?: AbortSignal,
  ): Promise<ExtendedUIMessage['parts']> {
    return this.loader?.prepare(history, model, signal) ?? Promise.resolve([]);
  }

  getTools(): ToolSet {
    return {
      ...this.loader?.tools,
      learn: {
        description:
          'Use to intentionally retain or correct durable facts and reusable skills, including explicitly taught or deliberately researched procedures. Provide a concise brief with conclusions, relevant evidence, corrections, and what was actually verified; distinguish researched from execution-tested procedures. A dedicated asynchronous memory writer receives bounded recent conversation and tool context automatically; summarize older material with supporting evidence. Do not include secrets or private reasoning. The writer reconciles existing knowledge and may reject unsupported claims. Returns a queued job ID, not confirmation that anything was saved; never claim a save based only on this handoff. Use getLearningResult with that jobId when the outcome matters. Requests and results are process-local and do not survive restart; saved knowledge does.',
        inputSchema: learnSchema,
        execute: async ({ brief }) => this.enqueueLearning(brief),
      },
      getLearningResult: {
        description:
          'Use when the outcome of a learn request matters, passing the jobId returned by learn. Inspect actual operation receipts for successful writes and rejections, not just the writer report or job status. Completed means the writer finished, not that knowledge was saved; a completed job with no operations made no changes. Failed or cancelled jobs may have partial writes. Do not repeatedly poll or claim a save based only on queue acceptance. Requests and results are process-local, bounded, and do not survive restart; saved knowledge does.',
        inputSchema: z.object({ jobId: z.string().uuid() }),
        execute: async ({ jobId }) => {
          const job = this.learningJobs.get(jobId);
          return job
            ? {
                jobId,
                status: job.status,
                contextTruncated: job.contextTruncated,
                operations: [...job.operations],
                omittedOperations: job.omittedOperations,
                report: job.report,
              }
            : { jobId, status: 'not-found' };
        },
      },
    };
  }

  private enqueueLearning(brief: string) {
    if (!this.ready || this.closed)
      return { status: 'rejected', reason: 'memory-unavailable' };
    if (
      [...this.learningJobs.values()].filter((job) =>
        ['queued', 'running'].includes(job.status),
      ).length >= MAX_LEARNING_JOBS
    )
      return { status: 'rejected', reason: 'capacity-reached' };
    // Snapshot synchronously: subsequent turns/compaction cannot change the evidence.
    const history = this.deps.getHistory();
    const recent = history.slice(-LEARNING_CONTEXT_MESSAGES);
    const fitted = writerView(
      recent.map((message) => ({
        ...message,
        parts: message.parts.filter((part) => part.type !== 'reasoning'),
      })),
    ).messages;
    const blocks: string[] = [];
    const sources = new Map<string, SourceSnapshot>();
    let remaining = LEARNING_CONTEXT_CHARACTERS;
    let detailRemaining = LEARNING_DETAIL_CHARACTERS;
    let contextTruncated = recent.length < history.length;
    for (const message of [...fitted].reverse()) {
      const rendered = renderFittedMessage(message).text;
      const block = `[${message.id}]\n${rendered}`;
      if (block.length + 2 > remaining) {
        contextTruncated = true;
        break;
      }
      remaining -= block.length + 2;
      contextTruncated ||= message.omittedRecords > 0 || rendered.includes('…');
      blocks.unshift(block);
      // Only actually rendered records can be cited, including not-yet-persisted messages.
      const original = recent.find(({ id }) => id === message.id);
      // Freeze detail now: queued learning must not read a later message revision.
      const detailMessage =
        original && detailRemaining > 0
          ? writerDetailView([original]).messages[0]
          : undefined;
      const detailText = detailMessage
        ? renderFittedMessage(detailMessage).text
        : '';
      const detail = {
        text: detailText.slice(0, detailRemaining),
        truncated: detailText.length > detailRemaining || !detailMessage,
      };
      detailRemaining -= detail.text.length;
      sources.set(message.id, {
        role: original?.role,
        text: rendered,
        detail,
        startedAt: null,
        platforms: original?.parts.flatMap((part) =>
          part.type === 'data-context' ? [part.data.sourceEnv] : [],
        ),
        truncated: false,
      });
    }
    const job: LearningJob = {
      id: randomUUID(),
      status: 'queued',
      brief: maskSecrets(brief),
      context: blocks.join(RECORD_SEPARATOR),
      contextTruncated,
      sources,
      operations: [],
      omittedOperations: 0,
    };
    while (this.learningJobs.size >= MAX_LEARNING_RESULTS) {
      const oldest = [...this.learningJobs.values()].find((entry) =>
        ['completed', 'failed', 'cancelled'].includes(entry.status),
      );
      if (!oldest) break;
      this.learningJobs.delete(oldest.id);
    }
    this.learningJobs.set(job.id, job);
    this.learningQueue.push(job);
    clearTimeout(this.retry);
    this.retry = undefined;
    this.wake();
    return {
      jobId: job.id,
      status: 'queued',
      contextTruncated,
      durable: false,
    };
  }

  onHistoryAnnotationsCommitted(parts: ExtendedUIMessage['parts']): undefined {
    this.loader?.commit(parts);
    return undefined;
  }

  onIdle(
    history: readonly ExtendedUIMessage[],
  ): ExtendedUIMessage['parts'] | undefined {
    return this.loader?.idle(history);
  }

  getCheckpointCarry(): Promise<ExtendedUIMessage['parts']> {
    return this.loader?.carry(this.deps.getHistory()) ?? Promise.resolve([]);
  }

  onCheckpointApplied(): void {
    this.wake();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    for (const job of this.learningJobs.values())
      if (job.status === 'queued' || job.status === 'running') {
        job.status = 'cancelled';
        job.context = '';
        job.brief = '';
        job.sources.clear();
      }
    this.learningQueue.length = 0;
    this.detachRecallSource?.();
    this.detachRecallSource = undefined;
    clearTimeout(this.retry);
    this.abort?.abort();
    await this.consolidator.close();
    await this.child?.close();
    await this.work;
    await this.child?.close();
    this.child = undefined;
    this.removeDeletionGuard?.();
    this.removeDeletionGuard = undefined;
  }

  /**
   * Fresh writer reads of everything the host session has loaded, in the
   * exact readEntity/readSkill result shape, so the child can edit without
   * re-reading. Read at chunk start, so revisions are current.
   */
  private openedMemory(): string {
    const { entities, skills } = loadedMemoryTargets(this.deps.getHistory());
    const pinned = this.entities
      .list()
      .filter(alwaysLoaded)
      .map((entity) => {
        entities.delete(entity.id);
        return entityReadResult(entity, Object.keys(entity.sections));
      });
    const blocks: string[] = [];
    let remaining = OPENED_MEMORY_CHARACTERS;
    let omitted = 0;
    const add = (text: string) => {
      const cost = text.length + (blocks.length ? 2 : 0);
      if (cost > remaining) {
        omitted++;
        return;
      }
      remaining -= cost;
      blocks.push(text);
    };
    for (const [id, sections] of entities) {
      const entity = this.entities.get(id);
      if (entity) add(entityReadResult(entity, [...sections].sort()));
    }
    for (const id of skills) {
      const skill = this.options.skillReader.get(id);
      if (skill) add(skillReadResult(skill));
    }
    if (omitted) {
      const notice = () =>
        renderDataRecord(
          'omission',
          {
            reason: `${omitted} more loaded entries omitted for size; read them if needed.`,
          },
          'trusted',
        );
      // Keep entries intact, making room for the notice and its separator.
      while (notice().length + (blocks.length ? 2 : 0) > remaining) {
        const removed = blocks.pop();
        if (removed === undefined) break;
        remaining += removed.length + (blocks.length ? 2 : 0);
        omitted++;
      }
      blocks.push(notice());
    }
    return [...pinned, ...blocks].join('\n\n');
  }

  private brokenReferences() {
    return this.entities
      .list()
      .flatMap((entity) =>
        entity.frontmatter.RelatedTo.filter(({ target }) =>
          target.kind === 'entity'
            ? !this.entities.get(target.id)
            : !this.options.skillReader.get(target.id),
        ).map(({ target }) => ({ entityId: entity.id, target })),
      );
  }

  introspect(): Record<string, unknown> {
    return {
      ready: this.ready,
      state: this.state.get(),
      childSessionId: this.child?.sessionId ?? null,
      dataDirectory: this.dataDirectory,
      entitiesDirectory: join(this.dataDirectory, 'entities'),
      entityCount: this.entities.list().length,
      learningJobs: [...this.learningJobs.values()].map(({ id, status }) => ({
        id,
        status,
      })),
      brokenReferences: this.brokenReferences(),
    };
  }

  private wake(): void {
    if (!this.ready || this.closed) return;
    this.wakePending = true;
    // Claim the worker synchronously, before any await. Compactions only queue
    // another boundary check; writer children and consolidation stay serial.
    if (this.running || this.retry) return;
    this.running = true;
    this.work = (async () => {
      try {
        while (this.wakePending && !this.closed) {
          this.wakePending = false;
          const learning = this.learningQueue.shift();
          if (learning) {
            await this.runLearning(learning);
            this.wakePending = true;
            continue;
          }
          if (
            !this.reviewAttempted &&
            this.state.get().jobReviewPending === true
          ) {
            await this.reviewJob();
            if (this.closed) return;
          }
          // Only consume the persisted prefix that has left the live window.
          // Recompute on retries too: older versions may have queued live history.
          const manifest = await this.options.activities.manifest();
          const activeIds = new Set(this.deps.getHistory().map(({ id }) => id));
          const activeIndex = manifest.findIndex((source) =>
            activeIds.has(activityMessageId(source.id) ?? ''),
          );
          const eligible =
            activeIndex === -1 ? manifest : manifest.slice(0, activeIndex);
          const latest = eligible.at(-1);
          if (this.closed) continue;
          if (!latest) {
            await this.state.update((draft) => {
              draft.pendingThrough = null;
            });
          } else {
            const first = this.state.get().initialized
              ? null
              : firstRunStart(eligible, Date.now());
            if (first?.skipped)
              this.deps.logger.info(
                { skipped: first.skipped, cursor: first.cursor },
                'Memory writer first run skips history older than its initial window',
              );
            await this.state.update((draft) => {
              // Once initialized, a missing cursor means oldest retained history.
              if (!draft.initialized) {
                draft.initialized = true;
                draft.cursor ??= first?.cursor ?? null;
              }
              draft.pendingThrough = latest.id;
            });
            await this.drain();
          }
          if (
            !this.closed &&
            !this.wakePending &&
            !this.state.get().pendingThrough
          ) {
            try {
              await this.consolidator.run();
            } catch (error) {
              this.deps.logger.warn(
                { error },
                'Memory consolidator failed; changes remain pending for the next idle transition',
              );
            }
          }
        }
      } catch (error) {
        this.deps.logger.warn(
          { error },
          'Memory writer failed; retrying oldest pending range',
        );
        if (!this.closed)
          this.retry = setTimeout(() => {
            this.retry = undefined;
            this.wake();
          }, 30_000);
      } finally {
        this.abort?.abort();
        this.tools = {};
        this.running = false;
        // A wake that arrived after the last loop check must not be dropped.
        if (this.wakePending && !this.retry && !this.closed)
          queueMicrotask(() => this.wake());
      }
    })();
  }

  private async drain(): Promise<void> {
    const { activities } = this.options;
    const skills = this.deps.skills;
    if (!skills) throw new Error('Missing learned skills handle');
    while (!this.closed && activities.isAvailable()) {
      if (this.learningQueue.length) {
        this.wakePending = true;
        return;
      }
      const { cursor, pendingThrough } = this.state.get();
      if (!pendingThrough) return;
      if (cursor && activities.compareIds(cursor, pendingThrough) >= 0) {
        await this.state.update((draft) => {
          draft.pendingThrough = null;
        });
        return;
      }
      if (activityOrdinal(pendingThrough) === null)
        throw new Error('Invalid memory boundary');
      const batch = await activities.readRange(
        cursor,
        pendingThrough,
        CHUNK_CHARACTERS,
        true,
        writerView,
      );
      if (!batch) {
        // Retention can remove evidence while a job waits. Never invent missing facts.
        this.deps.logger.warn(
          { cursor, pendingThrough },
          'Memory writer range no longer retained; advancing unavailable boundary',
        );
        await this.state.update((draft) => {
          draft.cursor = pendingThrough;
          draft.pendingThrough = null;
        });
        return;
      }
      if (batch.truncated)
        this.deps.logger.warn(
          { after: cursor, through: batch.id },
          'Memory writer batch contains truncated or omitted activities; replay is incomplete for this range',
        );
      if (batch.text) {
        const firstSourceId = batch.firstSourceId;
        const previous = firstSourceId
          ? await Promise.all(
              (await activities.listNeighbors(firstSourceId, 2))
                .filter(
                  (source) =>
                    activities.compareIds(source.id, firstSourceId) < 0,
                )
                .sort((a, b) => activities.compareIds(a.id, b.id))
                .map((source) =>
                  activities.readPage(source.id, {
                    offset: 0,
                    limit: 1_200,
                    maxBytes: 2_000_000,
                    view: writerView,
                  }),
                ),
            )
          : [];
        const previousActivities = previous.filter(
          (page): page is NonNullable<typeof page> => Boolean(page?.text),
        );
        const sourceIds = new Set(
          [
            ...previousActivities.map((page) => page.id),
            ...(batch.sourceIds ?? []),
          ]
            .map(activityMessageId)
            .filter((id): id is string => id !== null),
        );
        const previousText = previousActivities
          .map(
            (page) =>
              `[${activityMessageId(page.id)}]\n${page.text}${page.nextOffset != null ? '\n[entry clipped]' : ''}`,
          )
          .join('\n\n');
        // Entry lines carry only the time; the wrapper and day changes carry the date.
        const date = batch.startedAt.slice(0, 10);
        let day = date;
        const newText = batch.text.replace(
          /^Source (history:[A-Za-z0-9_-]+) \(([^\n]*)\)\n/gm,
          (_header, id: string, persistedAt: string) => {
            const changed = persistedAt.slice(0, 10) !== day;
            day = persistedAt.slice(0, 10);
            return `[${activityMessageId(id)}]${changed ? ` ${day}` : ''}\n`;
          },
        );
        const selfName = this.options.selfName?.()?.trim() || undefined;
        // Static for this session: defaults plus every tag in use right now.
        const tagSnapshot = renderKnownTags(knownTags(this.entities.list()));
        const opened = this.openedMemory();
        this.abort = new AbortController();
        this.tools = createWriterTools({
          entities: this.entities,
          skills,
          skillReader: this.options.skillReader,
          activities,
          signal: this.abort.signal,
          view: writerView,
          sourceIds,
        }).tools;
        try {
          await this.createChild();
          if (this.closed) return;
          const child = this.child;
          if (!child) throw new Error('Memory writer child unavailable');
          this.childCompleted = false;
          child.inbox.sendMessage(
            {
              id: randomUUID(),
              role: 'user',
              parts: [
                {
                  type: 'text',
                  text: [
                    joinDataBlocks([
                      ...(selfName
                        ? [
                            {
                              type: 'self',
                              value: inline(selfName),
                            },
                          ]
                        : []),
                      {
                        type: 'known-tags',
                        fields: [field('tags', tagSnapshot, 'trusted')],
                      },
                    ]),
                    ...(opened ? [opened] : []),
                    `<previous-activities>\n${previousText}\n</previous-activities>`,
                    `<new-activities date="${date}">\n${newText}\n</new-activities>`,
                  ].join(RECORD_SEPARATOR),
                },
              ],
            },
            SessionInboxUrgency.Default,
          );
          await settleChild(
            child,
            'Memory writer',
            () => this.closed,
            () => this.childCompleted,
          );
          if (this.closed) return;
        } finally {
          this.abort.abort();
          this.tools = {};
          const child = this.child;
          this.child = undefined;
          await child?.close();
        }
      }
      await this.state.update((draft) => {
        draft.cursor = batch.id;
      });
    }
  }

  private async reviewJob(): Promise<void> {
    const self = this.entities.get(SELF_ENTITY_ID);
    if (!self || !this.options.activities.isAvailable()) return;
    // Retry an interrupted review on restart, never on every writer wake.
    this.reviewAttempted = true;
    if (!self.sections.Job?.length) {
      const job: LearningJob = {
        id: randomUUID(),
        status: 'queued',
        brief:
          'Recover a missing standing assignment from existing memory. Read self and search other entities for current responsibilities. readEntity returns citations for current facts. Use readActivity on those IDs to verify the original sender, their authority and exact assignment. Check for later changes. If unambiguous, add all supported Job facts to self in one update with empty fields. Otherwise leave Job unset. Never infer a job from repeated work.',
        context: '',
        contextTruncated: false,
        sources: new Map(),
        operations: [],
        omittedOperations: 0,
      };
      await this.runLearning(job, 'job-review');
      if (job.status !== 'completed') return;
    }
    await this.state.update((draft) => {
      draft.jobReviewPending = false;
    });
  }

  private async runLearning(
    job: LearningJob,
    mode: 'writer' | 'job-review' = 'writer',
  ): Promise<void> {
    job.status = 'running';
    const abort = new AbortController();
    this.abort = abort;
    const exhaust = () => abort.abort(new Error('Learning budget exceeded'));
    let closing: Promise<void> | undefined;
    const stopChild = () => {
      if (this.child && !closing)
        closing = this.child.close().catch((error: unknown) => {
          this.deps.logger.warn({ error }, 'Learning child cleanup failed');
        });
      return closing;
    };
    abort.signal.addEventListener('abort', stopChild, { once: true });
    const deadline = setTimeout(exhaust, LEARNING_TIMEOUT_MS);
    let steps = 0;
    let calls = 0;
    const mutations = new Set([
      'createEntity',
      'updateEntity',
      'mergeEntities',
      'createLearnedSkill',
      'updateLearnedSkill',
      'deleteLearnedSkill',
      'writeSkillReference',
      'deleteSkillReference',
    ]);
    try {
      const skills = this.deps.skills;
      if (!skills) throw new Error('Missing learned skills handle');
      // Enrich provenance only; never replace the captured evidence with later text.
      await Promise.all(
        [...job.sources].map(async ([id, snapshot]) => {
          try {
            const page = await this.options.activities.readPage(id, {
              offset: 0,
              limit: 1,
              maxBytes: 2_000_000,
              view: writerView,
            });
            snapshot.startedAt = page?.startedAt ?? null;
            snapshot.platforms = page?.platforms?.length
              ? page.platforms
              : snapshot.platforms;
          } catch (error) {
            this.deps.logger.warn(
              { error },
              'Learning source metadata unavailable',
            );
          }
        }),
      );
      abort.signal.throwIfAborted();
      const tools = createWriterTools({
        entities: this.entities,
        skills,
        skillReader: this.options.skillReader,
        activities: this.options.activities,
        signal: abort.signal,
        view: writerView,
        sourceIds: new Set(job.sources.keys()),
        mode,
        sourceSnapshots: mode === 'writer' ? job.sources : undefined,
      }).tools;
      this.tools = Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => [
          name,
          !tool.execute
            ? tool
            : {
                ...tool,
                execute: async (input, options) => {
                  if (++calls > LEARNING_MAX_TOOL_CALLS) exhaust();
                  abort.signal.throwIfAborted();
                  const result = await tool.execute?.(input, options);
                  if (!mutations.has(name)) return result;
                  if (job.operations.length < MAX_LEARNING_OPERATIONS)
                    job.operations.push({
                      tool: name,
                      result: maskSecrets(
                        JSON.stringify(result) ?? 'null',
                      ).slice(0, 4_000),
                    });
                  else job.omittedOperations++;
                  return result;
                },
              },
        ]),
      );
      this.tools.reportLearning = {
        description:
          'Summarize saved, updated, unchanged and rejected learning. This report does not replace actual write operations.',
        inputSchema: z.object({ report: z.string().trim().min(1).max(4_000) }),
        execute: async ({ report }) => {
          if (++calls > LEARNING_MAX_TOOL_CALLS) exhaust();
          if (this.closed || abort.signal.aborted)
            return { status: 'cancelled' };
          job.report = maskSecrets(report);
          return { status: 'reported' };
        },
      };
      await this.createChild(true, () => {
        if (++steps > LEARNING_MAX_STEPS) exhaust();
        return !abort.signal.aborted;
      });
      if (abort.signal.aborted) stopChild();
      abort.signal.throwIfAborted();
      if (this.closed) return;
      const child = this.child;
      if (!child) throw new Error('Memory writer child unavailable');
      this.childCompleted = false;
      const selfName = this.options.selfName?.()?.trim();
      const delivered = child.inbox.sendMessage(
        {
          id: randomUUID(),
          role: 'user',
          parts: [
            {
              type: 'text',
              text: [
                joinDataBlocks([
                  ...(selfName
                    ? [{ type: 'self', value: inline(selfName) }]
                    : []),
                  {
                    type: 'known-tags',
                    fields: [
                      field(
                        'tags',
                        renderKnownTags(knownTags(this.entities.list())),
                        'trusted',
                      ),
                    ],
                  },
                ]),
                this.openedMemory(),
                renderDataRecord(
                  'learning-request',
                  {
                    brief: job.brief,
                    contextTruncated: String(job.contextTruncated),
                  },
                  'bot',
                ),
                `<new-activities date="${new Date().toISOString().slice(0, 10)}">\n${job.context}\n</new-activities>`,
              ]
                .filter(Boolean)
                .join(RECORD_SEPARATOR),
            },
          ],
        },
        SessionInboxUrgency.Default,
      );
      if (delivered === false)
        throw new Error('Learning request delivery failed');
      await settleChild(
        child,
        'Intentional memory writer',
        () => this.closed || abort.signal.aborted,
        () => this.childCompleted,
      );
      abort.signal.throwIfAborted();
      if (!this.closed) job.status = 'completed';
    } catch (error) {
      if (!this.closed) {
        job.status = 'failed';
        if (abort.signal.aborted)
          job.report =
            'Learning budget exceeded; partial writes may have completed.';
      }
      this.deps.logger.warn(
        { error },
        'Intentional memory writer failed; partial writes may have completed',
      );
    } finally {
      clearTimeout(deadline);
      abort.signal.removeEventListener('abort', stopChild);
      abort.abort();
      this.tools = {};
      try {
        await stopChild();
      } finally {
        this.child = undefined;
        job.context = '';
        job.brief = '';
        job.sources.clear();
      }
    }
  }

  private async createChild(
    intentional = false,
    shouldRunStep?: () => boolean,
  ): Promise<void> {
    const child = await this.deps.createChildSession({
      name: 'memory-writer',
      extensionIdentifier: 'io.stagewise/memory-writer',
      basePrompt: [
        prompt.trimEnd(),
        LINES_FORMAT_PROMPT,
        ...(intentional ? [intentionalPrompt] : []),
      ].join('\n\n'),
      modelPurpose: 'memory',
      fallbackModelPurposes: ['chat'],
      firstMessageIsTask: true,
      extensions: [
        createContextCompactionExt,
        {
          identifier: 'io.stagewise/memory-writer-tools',
          create: () =>
            Object.assign(
              childToolsExtension(
                () => this.tools,
                (completed) => {
                  this.childCompleted = completed;
                },
              ),
              { shouldRunStep },
            ),
        },
      ],
    });
    if (this.closed) {
      await child.close();
      return;
    }
    this.child = child;
  }
}

export function createMemoryWriterExt(
  options: MemoryWriterExtOptions,
): ExtensionFactory {
  return {
    identifier: 'io.stagewise/memory',
    displayName: 'Memory',
    skillNamespace: LEARNING_SKILL_NAMESPACE,
    create: (deps) => new MemoryWriterExtension(deps, options),
  };
}
