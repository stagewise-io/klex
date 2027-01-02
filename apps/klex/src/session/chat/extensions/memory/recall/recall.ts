import { randomUUID } from 'node:crypto';

import type { JSONValue } from '@ai-sdk/provider';
import { isToolUIPart, type ToolSet } from 'ai';
import { stringify } from 'yaml';
import { z } from 'zod';

import { type ActivityHistory, activityMessageId } from '@/activity-history';
import { createContextCompactionExt } from '@/session/chat/extensions/context-compaction';
import type {
  Extension,
  ExtensionDeps,
  ExtensionFactory,
  StepCompleteEvent,
} from '@/session/chat/extensions/extension-api';
import {
  formatMemory,
  formatSkill,
  materializeMemories,
  materializeSkills,
  resolveSkillReference,
} from '@/session/chat/extensions/memory/loading';
import {
  formatFacts,
  type MemoryEntity,
} from '@/session/chat/extensions/memory/writer/entities';
import { createNameLoaderExt } from '@/session/chat/extensions/name-loader';
import {
  createTimeExt,
  type TimeExtConfig,
} from '@/session/chat/extensions/time';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import { createHistoryView } from '@/session/chat/utils/history-view';
import { assembleInferenceInstructions } from '@/session/chat/utils/system-prompt';
import { SessionInboxUrgency } from '@/session/inbox';
import type { ChildSessionHandle } from '@/session/types';
import { headText, tailText } from '@/shared-utilities/text';
import type { SkillRegistry } from '@/skills';

import {
  parseRecallAnswer,
  type RecallAnswer,
  recallAnswerSchema,
} from './result';
import prompt from './system-prompt.md';

export interface MemoryRecallSource {
  snapshot(): Promise<MemoryEntity[]>;
  getHistory(): ExtendedUIMessage[];
}
export interface MemoryRecall {
  readonly extension: ExtensionFactory;
  attachSource(source: MemoryRecallSource): () => void;
}
export interface MemoryRecallOptions {
  time: TimeExtConfig;
  activities: Pick<
    ActivityHistory,
    'latest' | 'manifest' | 'readPage' | 'listNeighbors'
  >;
  skills: Pick<SkillRegistry, 'snapshot' | 'readReference'>;
}

// Recall reads canonical evidence, not the deliberately lossy learning projection.
const recallHistory = createHistoryView({
  filter: {
    text: {
      roles: ['user', 'assistant'],
      limit: { max: Number.MAX_SAFE_INTEGER, truncate: 'end' },
    },
    reasoning: false,
    tools: {
      input: {
        max: Number.MAX_SAFE_INTEGER,
        truncate: 'end',
        json: 'readable',
      },
      output: {
        max: Number.MAX_SAFE_INTEGER,
        truncate: 'end',
        json: 'readable',
      },
      error: { max: Number.MAX_SAFE_INTEGER, truncate: 'end' },
      skip: (name) => name === 'recall' || name === 'recallFromMemory',
    },
    context: {
      metadata: {
        max: Number.MAX_SAFE_INTEGER,
        truncate: 'end',
        json: 'readable',
      },
      text: { max: Number.MAX_SAFE_INTEGER, truncate: 'end' },
      resources: { limit: { max: Number.MAX_SAFE_INTEGER, truncate: 'end' } },
      media: 'placeholder',
    },
    summary: false,
  },
  // ActivityHistory paginates the rendered evidence. Never truncate before paging.
  lines: {},
});

/** Copy rendered context, not transcript/tool turns or live mutable store objects. */
function inheritedContext(
  history: ExtendedUIMessage[],
): ExtendedUIMessage['parts'] {
  const selected = history.map((message) => ({
    ...message,
    parts: message.parts.filter(
      (part) =>
        [
          'data-loadedMemories',
          'data-loadedMemorySections',
          'data-availableSkills',
          'data-activeSkills',
          'data-memoryLoadingStatus',
          'data-memoryUpdates',
          'data-context-summary',
        ].includes(part.type) ||
        ((part.type === 'tool-readMemorySection' ||
          (part.type === 'dynamic-tool' &&
            part.toolName === 'readMemorySection')) &&
          part.state === 'output-available'),
    ),
  }));
  return materializeMemories(
    materializeSkills(structuredClone(selected)),
  ).flatMap((message) => message.parts.filter((part) => part.type === 'text'));
}

/**
 * Input the asking session has not finished answering. The question under
 * recall is not evidence for its own answer. A finished reply calls no tool and
 * is not resumed by a continue or check message.
 */
function unansweredInputIds(
  history: readonly ExtendedUIMessage[],
): ReadonlySet<string> {
  const lastReply = history.findLastIndex(
    ({ role, parts }, index) =>
      role === 'assistant' &&
      !parts.some(isToolUIPart) &&
      !history[index + 1]?.parts.some(
        ({ type }) => type === 'data-continue' || type === 'data-check',
      ),
  );
  return new Set(
    history
      .slice(lastReply + 1)
      .filter(({ role }) => role === 'user')
      .map(({ id }) => id),
  );
}

export const RECALL_LIMITS = {
  steps: 8,
  calls: 12,
  historyCalls: 4,
  characters: 64000,
  softMs: 90000,
  hardMs: 120000,
  finalSteps: 2,
} as const;

const BOUNDED_NOTICE = '\n[Result bounded; evidence may be incomplete.]';
const SEARCH_PAGE_MATCHES = 20;

interface SearchMatch {
  id: string;
  /** The found text with the text around it. */
  before: string;
  hit: string;
  after: string;
  platforms: string[];
  offset: number;
}

interface SearchPage {
  /** How the filter was used. */
  status: string[];
  /** Which matches neither this page nor its continuation shows. */
  leftOut: string[];
  matches: string[];
  /** Sources that were not searched completely. */
  partial: string[];
  /** Where the next page starts. */
  continuation: string[];
}

/**
 * Builds a search result from whole parts that fit the allowance. A longer
 * result would be cut at its end, which loses matches or the continuation.
 *
 * `render` returns a page with at most `limit` matches. `context` is the share
 * of the text around each found text that it keeps.
 */
function fitSearchPage(
  render: (limit: number, context: number) => SearchPage,
  allowance: number,
): string {
  for (let limit = SEARCH_PAGE_MATCHES; limit > 0; limit--) {
    const page = render(limit, 1);
    const result = [
      ...page.status,
      ...page.leftOut,
      ...page.matches,
      ...page.partial,
      ...page.continuation,
    ].join('\n\n');
    if (result.length <= allowance) return result;
  }
  // The budget is almost used up: not even one match fits with its notes. Show
  // the match first, with less text around the found text if necessary. Then
  // add each note that still fits.
  const room = allowance - BOUNDED_NOTICE.length;
  const { status, leftOut, matches, partial, continuation } =
    [1, 0.5, 0.25]
      .map((context) => render(1, context))
      .find((page) => page.matches.join().length <= room) ?? render(1, 0);
  let result = matches.join();
  const add = (part: string) => {
    if (result.length + 2 + part.length > room) return false;
    result += `\n\n${part}`;
    return true;
  };
  status.forEach(add);
  // Without this note, the continuation would silently skip matches.
  if (leftOut.every(add)) continuation.forEach(add);
  partial.forEach(add);
  return `${result}${BOUNDED_NOTICE}`;
}

/** Finds text without regard to case and returns where it is in the original. */
function findText(
  text: string,
  query: string,
): { start: number; end: number } | null {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const lowerStart = lowerText.indexOf(lowerQuery);
  if (lowerStart < 0) return null;
  const lowerEnd = lowerStart + lowerQuery.length;
  if (lowerText.length === text.length)
    return { start: lowerStart, end: lowerEnd };
  // Some letters, such as "İ", are longer in lower case. Count them to get the
  // positions in the original text.
  let start = 0;
  let end = 0;
  let lowerLength = 0;
  for (const letter of text) {
    if (lowerLength >= lowerEnd) break;
    lowerLength += letter.toLowerCase().length;
    end += letter.length;
    if (lowerLength <= lowerStart) start = end;
  }
  return { start, end };
}

/** Names the environments of matches for a note, without repeats. */
function describeSources(matches: SearchMatch[]): string {
  const names = matches.flatMap(({ platforms }) =>
    platforms.length
      ? platforms.map((platform) => JSON.stringify(platform))
      : ['messages without a source'],
  );
  return [...new Set(names)].join(', ');
}

class RecallReader implements Extension {
  private answered = false;
  private steps = 0;
  private finalSteps = 0;
  private calls = 0;
  private historyCalls = 0;
  private remaining: number = RECALL_LIMITS.characters;
  private readonly startedAt = Date.now();
  private nudged = false;
  private finalizing = false;
  scannedBytes = 0;
  private currentAllowance = 12000;
  get finishedWithoutAnswer(): boolean {
    return !this.answered && this.finalSteps >= RECALL_LIMITS.finalSteps;
  }
  private get exhausted(): boolean {
    return (
      this.finalizing ||
      this.calls >= RECALL_LIMITS.calls ||
      this.historyCalls >= RECALL_LIMITS.historyCalls ||
      this.steps >= RECALL_LIMITS.steps ||
      this.remaining <= 0 ||
      Date.now() - this.startedAt >= RECALL_LIMITS.softMs
    );
  }
  continue(): void {
    if (this.answered || this.nudged || this.finishedWithoutAnswer) return;
    this.nudged = true;
    this.inbox.sendMessage(
      {
        id: randomUUID(),
        role: 'user',
        parts: [
          {
            type: 'text',
            text: this.exhausted
              ? 'Exploration budget exhausted. Call answerRecall now with supported partial findings and uncertainty. No further retrieval.'
              : 'Finish by calling answerRecall. Retrieve only a specific missing fact, not exhaustive history.',
          },
        ],
      },
      SessionInboxUrgency.Default,
    );
  }
  constructor(
    private readonly options: MemoryRecallOptions,
    private readonly source: MemoryRecallSource,
    private readonly unanswered: ReadonlySet<string>,
    private readonly inbox: ExtensionDeps['inbox'],
    private readonly answer: (answer: RecallAnswer) => void,
    private readonly signal: AbortSignal,
  ) {}

  private evidence<T extends { id: string }>(sources: T[]): T[] {
    return sources.filter(
      ({ id }) => !this.unanswered.has(activityMessageId(id) ?? ''),
    );
  }

  onStepComplete(event: StepCompleteEvent): void {
    if (event.generation) {
      this.nudged = false;
      if (this.finalizing) this.finalSteps++;
      else this.steps++;
      if (this.exhausted) this.finalizing = true;
    }
    // Only one continuation can be queued at a time.
    if (
      !this.answered &&
      event.generation &&
      !event.generationFailed &&
      !event.fatalError &&
      !event.shouldContinue
    )
      this.continue();
  }

  getTools(): ToolSet {
    const { activities, skills } = this.options;
    if (this.exhausted) this.finalizing = true;
    const tools: ToolSet = {
      answerRecall: {
        description:
          'Submit the final answer and close the helper. Plain text does not finish recall. Select exact supporting entity IDs, qualified skill IDs, sections and references in their separate fields. Sections and references also select their parents. Use empty lists where none apply.',
        inputSchema: recallAnswerSchema.strict(),
        execute: async (input) => {
          if (this.answered) return { accepted: false };
          const result = parseRecallAnswer(input);
          if (!result) return { error: 'Invalid recall answer' };
          const ids = result.entities;
          if (ids.length) {
            const known = new Set(
              (await this.source.snapshot()).map(({ id }) => id),
            );
            const unknown = ids.filter((id) => !known.has(id));
            if (unknown.length)
              return { error: 'Unknown entity IDs', entities: unknown };
          }
          const skillIds = result.skills;
          if (skillIds.length) {
            const known = new Set(
              (await skills.snapshot()).map(({ id }) => id),
            );
            const unknown = skillIds.filter((id) => !known.has(id));
            if (unknown.length)
              return { error: 'Unknown skill IDs', skills: unknown };
          }
          const entities = result.entitySections.length
            ? await this.source.snapshot()
            : [];
          for (const { entity, section } of result.entitySections)
            if (
              !entities.some(
                (item) =>
                  item.id === entity && Object.hasOwn(item.sections, section),
              )
            )
              return { error: 'Unknown entity section', entity, section };
          for (const { skill, reference } of result.skillReferences) {
            const item = (await skills.snapshot()).find(
              (item) => item.id === skill,
            );
            if (
              !item?.references?.includes(reference) ||
              skills.readReference(skill, reference) === null
            )
              return { error: 'Unknown skill reference', skill, reference };
          }
          if (this.answered) return { accepted: false };
          this.answered = true;
          this.answer(result);
          return { accepted: true };
        },
      },
      listEntities: {
        description:
          'Search memory names, types, identities, relations and facts by case-insensitive literal terms. Empty query lists all. Paginated.',
        inputSchema: z
          .object({
            query: z.string().max(200).default(''),
            offset: z.number().int().min(0).default(0),
          })
          .strict(),
        execute: async ({ query, offset }) => {
          const terms: string[] = query
            .toLowerCase()
            .split(/\s+/u)
            .filter(Boolean);
          const matches = (await this.source.snapshot())
            .filter(
              (entity) =>
                !terms.length ||
                terms.some((term) =>
                  JSON.stringify(entity).toLowerCase().includes(term),
                ),
            )
            .sort((a, b) => a.id.localeCompare(b.id));
          return {
            entities: matches.slice(offset, offset + 20).map((entity) => ({
              id: entity.id,
              title: entity.id,
              tags: entity.frontmatter.Tags,
              sections: Object.keys(entity.sections),
            })),
            nextOffset: offset + 20 < matches.length ? offset + 20 : null,
          };
        },
      },
      readEntity: {
        description:
          'Read current General facts and requested detail sections. Enable evidence to include sources and superseded versions.',
        inputSchema: z
          .object({
            id: z.string().min(1).max(1000),
            sections: z.array(z.string().max(100)).max(50).default([]),
            evidence: z.boolean().default(false),
          })
          .strict(),
        execute: async ({ id, sections, evidence = false }) => {
          const entity = (await this.source.snapshot()).find(
            (item) => item.id === id,
          );
          if (!entity) return { error: 'Memory not found' };
          return [
            formatMemory(
              {
                version: 1,
                kind: 'entity',
                title: entity.id,
                tags: entity.frontmatter.Tags,
                linkedIdentities: entity.frontmatter.LinkedIdentities,
                sections: Object.keys(entity.sections).filter(
                  (name) => name !== 'General',
                ),
                body: evidence
                  ? formatFacts(entity.sections.General ?? [])
                  : (entity.sections.General ?? [])
                      .map((fact) => `- ${fact.text}`)
                      .join('\n'),
              },
              `${entity.id}.md`,
            ),
            ...Object.entries(entity.sections)
              .filter(([name]) => name !== 'General' && sections.includes(name))
              .map(([section, facts]) =>
                formatMemory(
                  {
                    version: 1,
                    kind: 'detail',
                    title: entity.id,
                    section,
                    sections: [],
                    body: evidence
                      ? formatFacts(facts)
                      : facts.map((fact) => `- ${fact.text}`).join('\n'),
                  },
                  `${entity.id}.md`,
                ),
              ),
          ].join('\n\n');
        },
      },
      listSkills: {
        description:
          'List available skills and their reference names, read-only.',
        inputSchema: z
          .object({ offset: z.number().int().min(0).default(0) })
          .strict(),
        execute: async ({ offset }) => {
          const all = await skills.snapshot();
          return {
            skills: all
              .slice(offset, offset + 40)
              .map(({ id, description, references }) => ({
                id,
                description,
                references,
              })),
            nextOffset: offset + 40 < all.length ? offset + 40 : null,
          };
        },
      },
      readSkill: {
        description:
          'Read a skill body or one of its references without editing it. Omit reference, or pass null, for the skill body.',
        inputSchema: z
          .object({
            skill: z.string().min(1),
            reference: z.string().nullish(),
          })
          .strict(),
        execute: async ({ skill, reference: requested }) => {
          const reference = resolveSkillReference(skill, requested);
          const item = (await skills.snapshot()).find(
            (entry) => entry.id === skill,
          );
          if (!item) return { error: 'Unknown skill' };
          if (reference === undefined)
            return formatSkill(
              {
                title: item.id,
                description: item.description,
                body: item.body,
                references: item.references,
              },
              { referenceTool: 'readSkill' },
            );
          const content = skills.readReference(skill, reference);
          return content === null
            ? {
                error: 'Unknown reference',
                available: item.references ?? [],
                hint: 'Omit reference to read the skill body.',
              }
            : formatSkill({ title: item.id, body: content }, { reference });
        },
      },
      listHistory: {
        description: 'List retained canonical history sources, newest first.',
        inputSchema: z
          .object({ offset: z.number().int().min(0).default(0) })
          .strict(),
        execute: async ({ offset }) => {
          const sources = this.evidence(await activities.manifest()).reverse();
          return {
            sources: sources.slice(offset, offset + 100),
            nextOffset: offset + 100 < sources.length ? offset + 100 : null,
          };
        },
      },
      searchHistory: {
        description:
          'Search recent-first canonical history for a specific missing fact. Optional timestamp and source-environment hints are not authorization boundaries. Omit sourceEnv unless the question names a source. Older evidence may have expired.',
        inputSchema: z
          .object({
            query: z.string().trim().min(1).max(200),
            after: z.iso.datetime().optional(),
            before: z.iso.datetime().optional(),
            sourceEnv: z.string().min(1).max(200).optional(),
            offset: z.number().int().min(0).default(0),
          })
          .strict(),
        execute: async ({ query, offset, after, before, sourceEnv }) => {
          const allowance = this.currentAllowance;
          const afterTime = after ? Date.parse(after) : -Infinity;
          const beforeTime = before ? Date.parse(before) : Infinity;
          const sources = this.evidence(await activities.manifest())
            .filter((source) => {
              const persistedTime = Date.parse(source.persistedAt);
              return (
                (!after || persistedTime >= afterTime) &&
                (!before || persistedTime <= beforeTime)
              );
            })
            .reverse();
          // The caller guesses sourceEnv, so it only narrows a search in which
          // it matches something. Until then, every match is kept.
          const named: SearchMatch[] = [];
          const others: SearchMatch[] = [];
          const environments = new Set<string>();
          const environment = sourceEnv?.trim().toLowerCase();
          const isNamed = (platform: string) =>
            platform.trim().toLowerCase() === environment;
          let index = offset;
          let scannedBytes = 0;
          let unavailable = 0;
          const incomplete: { id: string; nextOffset: number }[] = [];
          while (
            index < sources.length &&
            index < offset + 100 &&
            scannedBytes < 2000000 &&
            (sourceEnv === undefined ? others : named).length <
              SEARCH_PAGE_MATCHES
          ) {
            this.signal.throwIfAborted();
            if (Date.now() - this.startedAt >= RECALL_LIMITS.softMs) break;
            const source = sources[index++];
            if (!source) break;
            const page = await activities
              .readPage(source.id, {
                offset: 0,
                limit: 60000,
                maxBytes: 2000000 - scannedBytes,
                view: (messages) => recallHistory.fit(messages),
              })
              .catch(() => null);
            scannedBytes += Math.max(source.bytes, page?.scannedBytes ?? 0);
            this.scannedBytes += Math.max(
              source.bytes,
              page?.scannedBytes ?? 0,
            );
            if (!page || page.truncated) unavailable++;
            if (page?.nextOffset != null)
              incomplete.push({ id: source.id, nextOffset: page.nextOffset });
            const found = page && findText(page.text, query);
            // These cover the whole message, even if only a part of its text was
            // read, so a partly searched source cannot hide an environment.
            const platforms = page?.platforms ?? [];
            for (const platform of platforms) environments.add(platform);
            if (page && found)
              (platforms.some(isNamed) ? named : others).push({
                id: source.id,
                before: page.text.slice(
                  Math.max(0, found.start - 150),
                  found.start,
                ),
                hit: page.text.slice(found.start, found.end),
                after: page.text.slice(found.end, found.end + 300),
                platforms,
                offset: index - 1,
              });
          }
          // Replies carry no environment, so a narrowed search keeps them. They
          // come last and never displace a named match.
          const candidates = named.length
            ? [...named, ...others.filter((match) => !match.platforms.length)]
            : others;
          const requested = JSON.stringify(sourceEnv);
          const elsewhere = sourceEnv !== undefined && !named.length;
          const unknown =
            elsewhere &&
            environments.size > 0 &&
            ![...environments].some(isNamed);
          // Only a search of all evidence can tell that no message has a name.
          const ignored =
            unknown &&
            offset === 0 &&
            index >= sources.length &&
            !after &&
            !before &&
            !unavailable;
          const found = [...environments]
            .map((platform) => JSON.stringify(platform))
            .join(', ');
          const filterNote = ignored
            ? `Ignored sourceEnv ${requested}: no searched message has it. Found: ${found}.`
            : unknown
              ? `No message from sourceEnv ${requested} in this part of the evidence; other parts may have one. Found: ${found}.`
              : `No match in sourceEnv ${requested} in scanned evidence.`;
          const render = (limit: number, context: number): SearchPage => {
            const shown = candidates.slice(0, limit);
            const last = shown.at(-1);
            const nextOffset =
              last && shown.length < (named.length || others.length)
                ? last.offset + 1
                : index;
            // The next page reports the matches after nextOffset.
            const hidden = named.length
              ? others.filter(
                  (match) =>
                    match.offset < nextOffset && !shown.includes(match),
                )
              : [];
            const status =
              unknown || (elsewhere && shown.length)
                ? [
                    `${filterNote}${!ignored && shown.length ? ` Matches labelled with another sourceEnv are NOT from ${requested}: say in the answer where they came from.` : ''}`,
                  ]
                : [];
            const leftOut = hidden.length
              ? [
                  `${hidden.length} more ${hidden.length === 1 ? 'match' : 'matches'} in other sources: ${describeSources(hidden)}. To see them, search without sourceEnv: ${JSON.stringify({ query, after, before, offset: hidden[0]?.offset })}`,
                ]
              : [];
            const matches = shown.length
              ? shown.map((match) => {
                  const { id, before, hit, after, platforms } = match;
                  const label =
                    elsewhere && platforms.length
                      ? ` (sourceEnv: ${describeSources([match])})`
                      : '';
                  const snippet = `${tailText(before, before.length * context)}${hit}${headText(after, after.length * context)}`;
                  return `source ${JSON.stringify(id)}${label}\n${snippet
                    .split('\n')
                    .map((line) => `¦${line}`)
                    .join('\n')}`;
                })
              : ['No match in scanned evidence. This is not proof of absence.'];
            const partial = [
              ...(unavailable || incomplete.length
                ? [
                    'Some evidence was unavailable or only partly searched. Search inspects at most the first 60000 rendered characters per source.',
                  ]
                : []),
              ...incomplete
                .slice(0, 5)
                .map(
                  (item) =>
                    `Source continuation: readHistory ${JSON.stringify({ id: item.id, offset: item.nextOffset })}`,
                ),
            ];
            const continuation =
              nextOffset < sources.length
                ? [
                    `Search continuation (same query and filters): ${JSON.stringify({ query, after, before, sourceEnv, offset: nextOffset })}`,
                  ]
                : [];
            return { status, leftOut, matches, partial, continuation };
          };
          return fitSearchPage(render, allowance);
        },
      },
      readHistory: {
        description: 'Read a canonical evidence page by exact source ID.',
        inputSchema: z
          .object({
            id: z.string().min(1),
            offset: z.number().int().min(0).default(0),
          })
          .strict(),
        execute: async ({ id, offset }) => {
          const page = await activities.readPage(id, {
            offset,
            limit: Math.max(1, Math.min(11000, this.currentAllowance - 1000)),
            maxBytes: 2000000,
            view: (messages) => recallHistory.fit(messages),
          });
          this.scannedBytes += page?.scannedBytes ?? 0;
          if (!page) return 'History unavailable; no evidence read.';
          return [
            `source ${JSON.stringify(id)} ${page.startedAt ?? ''}`,
            page.text,
            ...(page.nextOffset != null
              ? [
                  `Continuation: readHistory ${JSON.stringify({ id, offset: page.nextOffset })}`,
                ]
              : []),
            ...(page.truncated ? ['Evidence incomplete or bounded.'] : []),
          ].join('\n');
        },
      },
      listRecentHistory: {
        description:
          'List the latest retained activities to obtain source IDs.',
        inputSchema: z
          .object({ count: z.number().int().min(1).max(40).default(20) })
          .strict(),
        execute: async ({ count }) =>
          this.evidence(await activities.manifest()).slice(-count),
      },
      listHistoryNeighbors: {
        description:
          'Find activities immediately before and after a known source ID.',
        inputSchema: z
          .object({
            id: z.string().min(1),
            count: z.number().int().min(1).max(5).default(2),
          })
          .strict(),
        execute: async ({ id, count }) =>
          this.evidence(await activities.listNeighbors(id, count)),
      },
    };
    if (this.finalizing) return { answerRecall: tools.answerRecall! };
    for (const [name, tool] of Object.entries(tools)) {
      if (name === 'answerRecall' || !tool.execute) continue;
      const execute = tool.execute;
      tool.execute = async (input, context) => {
        this.signal.throwIfAborted();
        context.abortSignal?.throwIfAborted();
        if (this.exhausted) {
          this.finalizing = true;
          return 'Exploration budget exhausted. Call answerRecall with partial findings and uncertainty.';
        }
        this.calls++;
        if (name.toLowerCase().includes('history')) this.historyCalls++;
        const allowance = Math.min(12000, this.remaining);
        this.remaining -= allowance;
        this.currentAllowance = allowance;
        let used = 0;
        try {
          const output = await execute(input, context);
          const text =
            typeof output === 'string'
              ? output
              : stringify(output, {
                  lineWidth: 0,
                  aliasDuplicateObjects: false,
                });
          const bounded =
            text.length > allowance
              ? headText(
                  `${headText(text, allowance - BOUNDED_NOTICE.length)}${BOUNDED_NOTICE}`,
                  allowance,
                )
              : text;
          used = bounded.length;
          return bounded;
        } finally {
          this.remaining += allowance - used;
        }
      };
    }
    return tools;
  }
}

class RecallExtension implements Extension {
  private closed = false;
  private readonly pending = new Set<AbortController>();
  private readonly operations = new Set<Promise<unknown>>();
  constructor(
    private readonly deps: ExtensionDeps,
    private readonly options: MemoryRecallOptions,
    private readonly source: () => MemoryRecallSource | undefined,
  ) {}

  getTools(): ToolSet {
    return {
      recallFromMemory: {
        description:
          'When context lacks a detail that matters, search memories, skills and past activity before guessing or asking someone to repeat themselves. Include relevant names and known IDs as hints. Returns a brief answer with supporting context supplied separately. Read only.',
        inputSchema: z
          .object({ question: z.string().trim().min(1).max(12000) })
          .strict(),
        toModelOutput: ({ output }: { output: JSONValue }) => {
          const result = parseRecallAnswer(output);
          return result
            ? { type: 'text' as const, value: result.answer }
            : { type: 'json' as const, value: output };
        },
        execute: ({ question }, { abortSignal }) => {
          const operation = this.recall(question, abortSignal);
          this.operations.add(operation);
          void operation
            .finally(() => this.operations.delete(operation))
            .catch(() => undefined);
          return operation;
        },
      },
    };
  }

  private async recall(
    question: string,
    signal?: AbortSignal,
  ): Promise<RecallAnswer | { error: string }> {
    const source = this.source();
    if (this.closed) return { error: 'Recall is closed' };
    if (!source) return { error: 'Memory source unavailable' };
    const abort = new AbortController();
    let child: ChildSessionHandle | undefined;
    let closing: Promise<void> | undefined;
    const closeChild = () => {
      if (child && !closing)
        closing = child.close().catch((error: unknown) => {
          this.deps.logger.warn({ error }, 'Memory recall cleanup failed');
        });
      return closing;
    };
    abort.signal.addEventListener(
      'abort',
      () => {
        void closeChild();
      },
      { once: true },
    );
    let budgetExceeded = false;
    const exhaust = () => {
      budgetExceeded = true;
      abort.abort();
    };
    const deadline = setTimeout(exhaust, RECALL_LIMITS.hardMs);
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) abort.abort();
    this.pending.add(abort);
    let answer: RecallAnswer | undefined;
    let reader: RecallReader | undefined;
    let terminated = false;
    try {
      abort.signal.throwIfAborted();
      const context = inheritedContext(source.getHistory());
      const unanswered = unansweredInputIds(this.deps.getHistory());
      child = await this.deps.createChildSession({
        name: 'memory-recall',
        extensionIdentifier: 'io.stagewise/memory-recall',
        modelPurpose: 'memory',
        fallbackModelPurposes: ['chat'],
        firstMessageIsTask: true,
        basePrompt: assembleInferenceInstructions(prompt),
        extensions: [
          createNameLoaderExt,
          createTimeExt(this.options.time),
          createContextCompactionExt,
          {
            identifier: 'io.stagewise/memory-recall-reader',
            create: (deps) =>
              (reader = new RecallReader(
                this.options,
                source,
                unanswered,
                deps.inbox,
                (value) => {
                  answer ??= value;
                },
                abort.signal,
              )),
          },
        ],
        hooks: {
          onTerminated: () => {
            terminated = true;
          },
        },
      });
      if (abort.signal.aborted) void closeChild();
      abort.signal.throwIfAborted();
      if (
        child.inbox.sendMessage(
          {
            id: randomUUID(),
            role: 'user',
            parts: [
              ...context,
              { type: 'text', text: `Recall question:\n${question}` },
            ],
          },
          SessionInboxUrgency.Default,
        ) === false
      )
        throw new Error('Recall question delivery failed');
      while (answer === undefined) {
        abort.signal.throwIfAborted();
        if (reader?.finishedWithoutAnswer)
          throw new Error('Recall finalization exhausted');
        if (terminated || child.getSessionInfo().status === 'terminated')
          throw new Error('Recall helper terminated without an answer');
        const idle = await child.waitForIdle(250);
        if (idle && answer === undefined) {
          abort.signal.throwIfAborted();
          if (terminated || child.getSessionInfo().status === 'terminated')
            throw new Error('Recall helper terminated without an answer');
          reader?.continue();
        }
      }
      return answer;
    } catch (error) {
      this.deps.logger.warn({ error }, 'Memory recall failed');
      return {
        error: budgetExceeded
          ? 'Recall exceeded its time budget; no answer available. Do not retry the same question.'
          : abort.signal.aborted
            ? 'Recall cancelled'
            : 'Recall failed; no answer available',
      };
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      this.pending.delete(abort);
      await closeChild();
    }
  }

  async onClose(): Promise<void> {
    this.closed = true;
    for (const abort of this.pending) abort.abort();
    await Promise.allSettled(this.operations);
  }
}

class MemoryRecallModule implements MemoryRecall {
  private source: MemoryRecallSource | undefined;
  readonly extension: ExtensionFactory;
  constructor(options: MemoryRecallOptions) {
    this.extension = {
      identifier: 'io.stagewise/memory-recall',
      displayName: 'Memory recall',
      create: (deps) => new RecallExtension(deps, options, () => this.source),
    };
  }
  attachSource(source: MemoryRecallSource): () => void {
    this.source = source;
    return () => {
      if (this.source === source) this.source = undefined;
    };
  }
}
export function createMemoryRecall(options: MemoryRecallOptions): MemoryRecall {
  return new MemoryRecallModule(options);
}
