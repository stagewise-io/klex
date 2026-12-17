import type { ModelMessage } from 'ai';

import type { IntrospectionScope } from '@/introspection';
import { createExtensionHandler } from '@/session/chat/extension-handler';
import {
  type BaseExtensionDeps,
  createDataPart,
  type ResolvedModel,
} from '@/session/chat/extensions/extension-api';
import type {
  Fact,
  MemoryEntity,
} from '@/session/chat/extensions/memory/writer/entities';
import { MEMORY_DATA_PART_TRANSFORMERS } from '@/session/chat/extensions/memory/writer/writer';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import { cloneHistory } from '@/session/chat/utils/clone-history';
import { convertToModelMessagesExtended } from '@/session/chat/utils/convert-to-model-messages';
import { REALTIME_SOURCE_ENV } from '@/session/interaction/commit-messages';
import type { Skill } from '@/skills';

import { createMemoryLoader } from './loading';

/**
 * Deterministic voice-call session shaped like a production memory store:
 * ~155 load candidates, a history that grows with transcripts, events,
 * MCP tool output, entity updates and section reads, and one memory
 * annotation per step. Drives the real annotation, loading and conversion path.
 */
export interface RealisticSessionOptions {
  seed?: number;
  entities?: number;
  skills?: number;
  /** Append bulky tool results, like a coding or search-heavy session. */
  toolOutputBytes?: number;
  /** Short voice transcript fragments per turn, shaped like Gemini Live input. */
  transcriptFragments?: number;
  /** Edit entity and skill load rules every few turns. */
  ruleChanges?: boolean;
  /** Let the session go idle after every this many steps. */
  idleEvery?: number;
}
export interface RealisticStepResult {
  modelMessages: ModelMessage[];
  annotationMs: number;
  copyMs: number;
  convertMs: number;
}
export interface RealisticSession {
  readonly history: ExtendedUIMessage[];
  /** Appends the next turn's messages without preparing a step. */
  advance(): Promise<void>;
  /** Runs the step's history pipeline: annotate, copy, convert. */
  step(): Promise<RealisticStepResult>;
}

const FIRST = [
  'Ada',
  'Grace',
  'Linus',
  'Margaret',
  'Alan',
  'Barbara',
  'Ken',
  'Frances',
  'Dennis',
  'Radia',
  'Edsger',
  'Hedy',
  'Tim',
  'Katherine',
  'Donald',
  'Sophie',
];
const LAST = [
  'Lovelace',
  'Hopper',
  'Torvalds',
  'Hamilton',
  'Turing',
  'Liskov',
  'Thompson',
  'Allen',
  'Ritchie',
  'Perlman',
  'Dijkstra',
  'Lamarr',
];
const WORDS =
  'release backlog ticket deploy rollout incident review budget customer contract roadmap sprint migration latency invoice meeting onboarding pipeline dashboard alert'.split(
    ' ',
  );

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const model: ResolvedModel = {
  modelId: 'fixture',
  displayName: 'Fixture',
  contextSize: 200_000,
  inputCapabilities: {},
};

const noop = () => undefined;
const logger = {
  info: noop,
  warn: noop,
  error: noop,
  debug: noop,
  trace: noop,
  child: () => logger,
} as unknown as BaseExtensionDeps['logger'];

function scope(): IntrospectionScope {
  return {
    path: [],
    introspect: noop,
    child: () => scope(),
    removeChild: noop,
  } as unknown as IntrospectionScope;
}

export function createRealisticSession(
  options: RealisticSessionOptions = {},
): RealisticSession {
  const next = random(options.seed ?? 1);
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(next() * items.length)]!;
  const sentence = (words: number, mention?: string) => {
    const out: string[] = [];
    for (let i = 0; i < words; i++) out.push(pick(WORDS));
    if (mention) out.splice(Math.floor(next() * out.length), 0, mention);
    return out.join(' ');
  };
  const fact = (text: string): Fact => ({
    text,
    sources: [{ id: `src-${Math.floor(next() * 1e6)}`, label: 'call' }],
    history: [],
  });

  const names: string[] = [];
  const entities: MemoryEntity[] = [];
  const entityCount = options.entities ?? 140;
  for (let i = 0; i < entityCount; i++) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[Math.floor(i / FIRST.length) % LAST.length]}${i >= FIRST.length * LAST.length ? ` ${i}` : ''}`;
    names.push(name);
    const sections: Record<string, Fact[]> = {
      General: Array.from({ length: 3 + Math.floor(next() * 9) }, () =>
        fact(sentence(14 + Math.floor(next() * 12))),
      ),
    };
    for (const section of ['Work', 'Preferences', 'History'].slice(
      0,
      Math.floor(next() * 4),
    ))
      sections[section] = Array.from(
        { length: 2 + Math.floor(next() * 4) },
        () => fact(sentence(16)),
      );
    const handle = `U${String(100000 + i)}`;
    entities.push({
      id: name,
      frontmatter: {
        FormatVersion: 9,
        Tags: ['people'],
        CreatedAt: '2026-01-01T00:00:00.000Z',
        LastUpdatedAt: '2026-01-01T00:00:00.000Z',
        LastReadAt: null,
        LinkedIdentities:
          i % 5 === 0 ? [{ server: 'slack', match: { user: handle } }] : [],
        LoadOn: [
          { type: 'contentPattern', pattern: name },
          ...(i % 3 === 0
            ? [{ type: 'contentPattern' as const, pattern: handle }]
            : []),
          ...(i % 7 === 0
            ? [
                {
                  type: 'toolCallPattern' as const,
                  mcpServer: 'linear',
                  toolName: 'get_issue',
                  arguments: [
                    {
                      path: 'id',
                      match: 'glob' as const,
                      value: `KLX-${i}*`,
                    },
                  ],
                },
              ]
            : []),
          ...(i % 11 === 0
            ? [
                {
                  type: 'eventDataPattern' as const,
                  server: 'slack',
                  conditions: [
                    {
                      path: 'channel',
                      match: 'exact' as const,
                      value: `C${i}`,
                    },
                  ],
                },
              ]
            : []),
        ],
        RelatedTo:
          i > 0
            ? [
                {
                  relationship: 'works with',
                  target: { kind: 'entity', id: names[i - 1]! },
                },
              ]
            : [],
        TrustScore: 2,
        AuthorityScore: 5,
      },
      sections,
    } as MemoryEntity);
  }
  entities.push({
    id: 'self',
    frontmatter: {
      FormatVersion: 9,
      Tags: ['self'],
      CreatedAt: '2026-01-01T00:00:00.000Z',
      LastUpdatedAt: '2026-01-01T00:00:00.000Z',
      LastReadAt: null,
      LinkedIdentities: [],
      LoadOn: [],
      RelatedTo: [],
      TrustScore: 2,
      AuthorityScore: 5,
    },
    sections: {
      General: Array.from({ length: 8 }, () => fact(sentence(18))),
      'Experience & Milestones': [fact(sentence(18))],
    },
  } as MemoryEntity);

  const skills: Skill[] = Array.from(
    { length: options.skills ?? 15 },
    (_, i) =>
      ({
        id: `team/skill-${i}`,
        description: sentence(10),
        body: Array.from({ length: 30 }, () => sentence(12)).join('\n'),
        references: i % 4 === 0 ? ['checklist'] : [],
        metadata: {
          loadOn: [{ type: 'contentPattern', pattern: `procedure ${i}` }],
        },
      }) as unknown as Skill,
  );

  const loader = createMemoryLoader({
    entities: { snapshot: async () => structuredClone(entities) },
    skills: {
      snapshot: async () => structuredClone(skills),
      readReference: (id, reference) =>
        reference === 'checklist' ? `Checklist for ${id}\n- verify` : null,
    },
    logger,
  });
  const deps = {
    getHistory: () => history,
    insertMessageAfter: () => true,
    checkpoints: { commit: () => ({ status: 'pending' }), isPending: noop },
    inbox: { send: noop, sendMessage: noop, close: noop },
    config: { get: () => ({}) },
    modelResolver: {},
    makeDecision: async () => ({ status: 'unavailable' }),
    generateText: async () => ({ success: false, failureReason: 'no-models' }),
    logger,
    logging: { child: () => logger },
    mcp: {},
    sessionContext: { kind: 'default', sessionId: 'fixture' },
    createChildSession: noop,
    sessionId: 'fixture',
  } as unknown as BaseExtensionDeps;
  const handler = createExtensionHandler({
    extensionDeps: deps,
    dataDirectory: '/tmp/klex-memory-fixture',
    sessionId: 'fixture',
    introspectionScope: scope(),
    factories: [
      {
        identifier: 'io.stagewise/memory-fixture',
        create: () => ({
          dataPartTransformers: MEMORY_DATA_PART_TRANSFORMERS,
          prepareHistoryAnnotations: (history, resolved, signal) =>
            loader.prepare(history, resolved, signal),
          onHistoryAnnotationsCommitted: (parts) => {
            loader.commit(parts);
            return undefined;
          },
          onIdle: (history) => loader.idle(history),
        }),
      },
    ],
  });

  const history: ExtendedUIMessage[] = [];
  let turn = 0;
  let id = 0;
  const messageId = () => `m-${++id}`;
  const toolBytes = options.toolOutputBytes ?? 1500;

  async function advance(): Promise<void> {
    turn++;
    const mentioned = pick(names);
    if (turn % 2 === 1)
      history.push({
        id: messageId(),
        role: 'user',
        parts: [
          {
            type: 'data-context',
            data: {
              sourceEnv: 'realtime',
              metadata: { origin: 'realtime', kind: 'transcript' },
              content: [
                {
                  type: 'text',
                  text: sentence(
                    12 + Math.floor(next() * 20),
                    next() < 0.6 ? mentioned : undefined,
                  ),
                },
              ],
            },
          },
        ],
      } as ExtendedUIMessage);
    if (turn % 4 === 0) {
      const index = Math.floor(next() * entityCount);
      history.push({
        id: messageId(),
        role: 'user',
        parts: [
          {
            type: 'data-context',
            data: {
              sourceEnv: 'slack',
              metadata: {
                origin: 'events',
                type: 'message',
                data: {
                  user: `U${100000 + index}`,
                  channel: `C${index}`,
                  text: sentence(15),
                },
              },
              content: [{ type: 'text', text: sentence(15) }],
            },
          },
        ],
      } as ExtendedUIMessage);
    }
    const parts: ExtendedUIMessage['parts'] = [
      { type: 'text', text: sentence(20 + Math.floor(next() * 30)) },
    ];
    if (turn % 3 === 0) {
      const issue = `KLX-${Math.floor(next() * entityCount)}`;
      const rows: string[] = [];
      while (rows.join('').length < toolBytes)
        rows.push(sentence(12, next() < 0.15 ? pick(names) : undefined));
      parts.push(
        {
          type: 'dynamic-tool',
          toolName: 'linear__get_issue',
          toolCallId: `call-${turn}`,
          state: 'output-available',
          input: { id: issue },
          output: { id: issue, title: sentence(6), comments: rows },
        } as ExtendedUIMessage['parts'][number],
        createDataPart('mcpInvocations', [
          { namespace: 'linear', name: 'get_issue', input: { id: issue } },
        ]) as unknown as ExtendedUIMessage['parts'][number],
      );
    }
    if (turn % 9 === 0)
      parts.push({
        type: 'text',
        text: `Following procedure ${Math.floor(next() * skills.length)} now.`,
      });
    if (turn % 15 === 0) {
      const target = pick(entities.filter((e) => e.sections.Work));
      const execute = loader.tools.readMemorySection!.execute as (
        input: { entity: string; sectionName: string },
        options: unknown,
      ) => Promise<unknown>;
      parts.push({
        type: 'tool-readMemorySection',
        toolCallId: `read-${turn}`,
        state: 'output-available',
        input: { entity: target.id, sectionName: 'Work' },
        output: await execute(
          { entity: target.id, sectionName: 'Work' },
          { toolCallId: `read-${turn}`, messages: [] },
        ),
      } as unknown as ExtendedUIMessage['parts'][number]);
    }
    history.push({ id: messageId(), role: 'assistant', parts });
    for (let index = 0; index < (options.transcriptFragments ?? 0); index++) {
      const words = 1 + Math.floor(next() * 4);
      history.push(
        legacyTranscriptMessage(
          messageId(),
          new Date(1_800_000_000_000 + id * 400).toISOString(),
          sentence(words, next() < 0.05 ? mentioned : undefined),
        ),
      );
    }
    if (options.ruleChanges && turn % 12 === 0) {
      const entity = entities[Math.floor(next() * entityCount)]!;
      const rules = entity.frontmatter.LoadOn;
      entity.frontmatter.LoadOn =
        rules.length > 1
          ? rules.slice(0, -1)
          : [...rules, { type: 'contentPattern', pattern: pick(WORDS) }];
      if (turn % 24 === 0 && skills.length > 0) {
        const skill = skills[Math.floor(next() * skills.length)]!;
        skill.metadata.loadOn = [
          { type: 'contentPattern', pattern: `${pick(WORDS)} ${pick(WORDS)}` },
        ];
      }
    }
    if (turn % 10 === 0) {
      const entity = entities[names.indexOf(mentioned)]!;
      entity.sections.General!.push(fact(sentence(14)));
      if (entity.sections.Work) entity.sections.Work.push(fact(sentence(10)));
    }
  }

  let steps = 0;
  async function step(): Promise<RealisticStepResult> {
    const started = performance.now();
    await handler.prepareHistoryAnnotations(history, model);
    const annotated = performance.now();
    if (options.idleEvery && ++steps % options.idleEvery === 0)
      handler.runIdleHooks(history);
    const copy = cloneHistory(history);
    const copied = performance.now();
    const modelMessages = await convertToModelMessagesExtended(
      copy,
      handler.getDataPartTransformers(),
    );
    return {
      modelMessages,
      annotationMs: annotated - started,
      copyMs: copied - annotated,
      convertMs: performance.now() - copied,
    };
  }

  return { history, advance, step };
}

/**
 * One caller fragment as recorded before voice transcripts were batched.
 * Restored windows still hold such messages.
 */
export function legacyTranscriptMessage(
  id: string,
  timestamp: string,
  text: string,
): ExtendedUIMessage {
  return {
    id,
    role: 'user',
    parts: [
      {
        type: 'data-context',
        data: {
          sourceEnv: REALTIME_SOURCE_ENV,
          metadata: { kind: 'realtime-transcript', timestamp, speaker: 'user' },
          content: [
            { type: 'text', text: `[Realtime user transcript]\n${text}` },
          ],
        },
      },
    ],
  };
}
