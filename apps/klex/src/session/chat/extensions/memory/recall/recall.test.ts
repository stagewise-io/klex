import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { createActivityFixture } from '@/activity-history/test-support';
import type {
  Extension,
  StepCompleteEvent,
} from '@/session/chat/extensions/extension-api';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import type { ChildSessionHandle, ChildSessionOptions } from '@/session/types';
import { makeDeps } from '@/shared-utilities/test-utils';

import { createMemoryRecall, RECALL_LIMITS } from './recall';

function tools(extension: Extension): ToolSet {
  if (!extension.getTools) throw new Error('Missing tools');
  return extension.getTools({} as never);
}
async function call(
  set: ToolSet,
  name: string,
  input: unknown,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  const tool = set[name];
  if (!tool?.execute) throw new Error(`Missing executable tool: ${name}`);
  return tool.execute(input as never, {
    context: undefined,
    toolCallId: 'test',
    messages: [],
    abortSignal,
  });
}
function setup() {
  let reader: Extension;
  let options: ChildSessionOptions;
  const messages: ExtendedUIMessage[] = [
    {
      id: 'main',
      role: 'user',
      parts: [
        {
          type: 'data-loadedMemories',
          data: {
            'person/ada.md': JSON.stringify({
              version: 1,
              kind: 'entity',
              title: 'Ada',
              body: 'Owns deployment',
              sections: ['Details'],
            }),
          },
        } as never,
      ],
    },
  ];
  const activities = {
    latest: vi.fn(async () => []),
    manifest: vi.fn(async () => [{ id: 'source-1', bytes: 100 }]),
    readPage: vi.fn(async () => ({
      text: 'deployment evidence',
      scannedBytes: 100,
      truncated: false,
    })),
    listNeighbors: vi.fn(async () => []),
  };
  const skills = {
    snapshot: vi.fn(async () => []),
    readReference: vi.fn(() => null),
  };
  const source = {
    snapshot: vi.fn(async () => []),
    getHistory: () => messages,
  };
  const child = {
    sessionId: 'recall-child',
    inbox: { sendMessage: vi.fn(() => true) },
    close: vi.fn(async () => undefined),
    getSessionInfo: vi.fn(() => ({ status: 'active' })),
    waitForIdle: vi.fn(async () => {
      await call(tools(reader), 'answerRecall', {
        answer: 'Ada owns deployment.',
      });
      return true;
    }),
  };
  const readerInbox = { sendMessage: vi.fn(() => true) };
  const deps = makeDeps({
    createChildSession: vi.fn(async (requested: ChildSessionOptions) => {
      options = requested;
      const factory = requested.extensions.find((factory) =>
        factory.identifier.endsWith('-reader'),
      );
      if (!factory) throw new Error('Missing reader');
      reader = factory.create(makeDeps({ inbox: readerInbox as never }));
      return child as unknown as ChildSessionHandle;
    }),
  });
  const recall = createMemoryRecall({
    time: { timeUpdatePeriod: 60, timezone: 'Europe/Berlin' },
    activities: activities as never,
    skills: skills as never,
  });
  const detach = recall.attachSource(source);
  const extension = recall.extension.create(deps);
  return {
    recall,
    readerInbox,
    detach,
    extension,
    child,
    activities,
    skills,
    source,
    deps,
    messages,
    reader: () => reader,
    options: () => options,
  };
}

describe('temporary memory recall', () => {
  it('reserves parallel retrieval allowances and finishes with supported partial findings', async () => {
    const h = setup();
    h.activities.readPage.mockImplementation(async () => {
      await Promise.resolve();
      return { text: 'x'.repeat(20000), scannedBytes: 100, truncated: false };
    });
    h.child.waitForIdle.mockImplementationOnce(async () => {
      const set = tools(h.reader());
      const outputs = await Promise.all(
        Array.from({ length: 10 }, () =>
          call(set, 'readHistory', { id: 'source-1', offset: 0 }),
        ),
      );
      expect(h.activities.readPage).toHaveBeenCalledTimes(
        RECALL_LIMITS.historyCalls,
      );
      expect(
        outputs.filter((item) =>
          String(item).includes('Exploration budget exhausted'),
        ),
      ).toHaveLength(6);
      expect(
        outputs
          .slice(0, 4)
          .reduce<number>((sum, item) => sum + String(item).length, 0),
      ).toBeLessThanOrEqual(RECALL_LIMITS.characters);
      expect(Object.keys(tools(h.reader()))).toEqual(['answerRecall']);
      await call(tools(h.reader()), 'answerRecall', {
        answer: 'Evidence is incomplete; ownership remains uncertain.',
      });
      return true;
    });
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Owner?' }),
    ).resolves.toHaveProperty(
      'answer',
      'Evidence is incomplete; ownership remains uncertain.',
    );
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('enters answer-only finalization after the soft deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      h.child.waitForIdle.mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(RECALL_LIMITS.softMs);
        expect(Object.keys(tools(h.reader()))).toEqual(['answerRecall']);
        await call(tools(h.reader()), 'answerRecall', {
          answer: 'No supported answer found.',
        });
        return true;
      });
      await expect(
        call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
      ).resolves.toHaveProperty('answer');
      expect(h.activities.readPage).not.toHaveBeenCalled();
      expect(h.child.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hard-expires an unanswered helper and cleans it up exactly once', async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      h.child.waitForIdle.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(RECALL_LIMITS.hardMs);
        return false;
      });
      await expect(
        call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
      ).resolves.toEqual({
        error:
          'Recall exceeded its time budget; no answer available. Do not retry the same question.',
      });
      expect(h.child.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z'],
    ['2026-02-01T00:00:00.0Z', '2026-02-01T00:00:00.0000Z'],
    ['2026-02-01T00:00:00.0000Z', '2026-02-01T00:00:00.0Z'],
  ])(
    'filters by timestamp instants with bounds %s to %s',
    async (after, before) => {
      const h = setup();
      h.activities.manifest.mockResolvedValue([
        { id: 'earlier', bytes: 100, persistedAt: '2026-01-31T23:59:59.999Z' },
        { id: 'boundary', bytes: 100, persistedAt: '2026-02-01T00:00:00.000Z' },
        { id: 'later', bytes: 100, persistedAt: '2026-02-01T00:00:00.001Z' },
      ] as never);
      await call(tools(h.extension), 'recallFromMemory', {
        question: 'Recall',
      });
      const search = tools(h.reader()).searchHistory;
      if (!search) throw new Error('Expected searchHistory tool');
      const input = { query: 'deployment', offset: 0, after, before };
      expect(
        (search.inputSchema as { parse: (value: unknown) => unknown }).parse(
          input,
        ),
      ).toEqual(input);
      await call(tools(h.reader()), 'searchHistory', input);
      expect(
        h.activities.readPage.mock.calls.map((args) => (args as unknown[])[0]),
      ).toEqual(['boundary']);
    },
  );

  it('filters timestamps before reads and source environments from canonical metadata', async () => {
    const h = setup();
    h.activities.manifest.mockResolvedValue([
      { id: 'old', bytes: 100, persistedAt: '2025-01-01T00:00:00.000Z' },
      { id: 'matching', bytes: 100, persistedAt: '2026-02-01T00:00:00.000Z' },
      { id: 'other-env', bytes: 100, persistedAt: '2026-03-01T00:00:00.000Z' },
    ] as never);
    h.activities.readPage.mockImplementation(
      async (...args: unknown[]) =>
        ({
          text: 'deployment evidence',
          scannedBytes: 100,
          truncated: false,
          platforms: [args[0] === 'matching' ? 'slack' : 'web'],
        }) as never,
    );
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    const result = await call(tools(h.reader()), 'searchHistory', {
      query: 'deployment',
      offset: 0,
      after: '2026-01-01T00:00:00.000Z',
      before: '2026-12-01T00:00:00.000Z',
      sourceEnv: 'slack',
    });
    expect(result).toContain('source "matching"');
    expect(result).not.toContain('other-env');
    expect(
      h.activities.readPage.mock.calls.map((args) => (args as unknown[])[0]),
    ).toEqual(['other-env', 'matching']);
    console.info('recall scoped history fixture', {
      retrievalCalls: 1,
      sourcesRead: 2,
      scannedBytes: 200,
      outputCharacters: String(result).length,
    });
  });

  describe('search by source environment', () => {
    type Entry = {
      id: string;
      text: string;
      platforms?: string[];
      nextOffset?: number;
    };
    const from =
      (...platforms: string[]) =>
      (id: string, text: string): Entry => ({ id, text, platforms });
    const slack = from('slack');
    const whatsapp = from('whatsapp');
    const reply = from();
    const many = (
      count: number,
      create: (id: string, text: string) => Entry,
      prefix: string,
      text: string,
    ) =>
      Array.from({ length: count }, (_, index) =>
        create(`${prefix}-${index}`, text),
      );

    /** Entries are newest first, the order in which a search reads them. */
    async function search(
      entries: Entry[],
      input: Record<string, unknown>,
      unreadable?: string,
      charactersLeft: number = RECALL_LIMITS.characters,
    ) {
      const h = setup();
      h.activities.manifest.mockResolvedValue(
        entries
          .map(({ id }) => ({
            id,
            bytes: 100,
            persistedAt: '2026-02-01T00:00:00.000Z',
          }))
          .reverse() as never,
      );
      h.activities.readPage.mockImplementation(
        async (...args: unknown[]) =>
          (args[0] === unreadable
            ? null
            : {
                ...entries.find(({ id }) => id === args[0]),
                scannedBytes: 100,
                truncated: false,
              }) as never,
      );
      await call(tools(h.extension), 'recallFromMemory', {
        question: 'Recall',
      });
      const set = tools(h.reader());
      h.skills.snapshot.mockResolvedValue([
        { id: 'deploy', references: ['flags'] },
      ] as never);
      const spend = async (characters: number) => {
        h.skills.readReference.mockReturnValue('x'.repeat(characters) as never);
        return String(
          await call(set, 'readSkill', { skill: 'deploy', reference: 'flags' }),
        ).length;
      };
      let spare = RECALL_LIMITS.characters - charactersLeft;
      if (spare > 0) {
        const overhead = (await spend(1)) - 1;
        spare -= overhead + 1;
        while (spare > 0)
          spare -= await spend(Math.min(12000, spare) - overhead);
        expect(spare).toBe(0);
      }
      const { inputSchema } = set.searchHistory as unknown as {
        inputSchema: { parse: (value: unknown) => unknown };
      };
      return String(await call(set, 'searchHistory', inputSchema.parse(input)));
    }
    const shown = (result: string) =>
      [...result.matchAll(/^source "([^"]+)"/gm)].map((match) => match[1]);
    const continuation = (result: string) => {
      const line = /^Search continuation [^{]*(\{.*\})$/m.exec(result)?.[1];
      return line ? (JSON.parse(line) as Record<string, unknown>) : null;
    };
    const withoutEnvironment = (result: string) => {
      const line = /search without sourceEnv: (\{.*\})$/m.exec(result)?.[1];
      return line ? (JSON.parse(line) as Record<string, unknown>) : null;
    };
    async function searchAllPages(
      entries: Entry[],
      input: Record<string, unknown>,
    ) {
      const pages: string[] = [];
      let next: Record<string, unknown> | null = input;
      while (next && pages.length < 20) {
        pages.push(await search(entries, next));
        next = continuation(pages.at(-1) ?? '');
      }
      return pages;
    }
    const ids = (entries: Entry[]) => entries.map(({ id }) => id);

    it('finds a match in another environment when the named one has none', async () => {
      const result = await search(
        [
          slack('slack-1', 'lunch at noon'),
          whatsapp('whatsapp-1', 'the quota is 65 GB'),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['whatsapp-1']);
      expect(result).toContain('source "whatsapp-1" (sourceEnv: "whatsapp")');
      expect(result).toContain('No match in sourceEnv "slack"');
      expect(result).toContain(
        'NOT from "slack": say in the answer where they came from',
      );
      expect(result).not.toContain('Ignored sourceEnv');
    });

    it.each(['default', 'any', '*', 'sla', 'slack,whatsapp', '   ', 'a "b"'])(
      'ignores an environment that no message has and names the real ones (%j)',
      async (sourceEnv) => {
        const entries = [
          slack('slack-1', 'lunch at noon'),
          reply('reply-1', 'the quota is saved'),
          whatsapp('whatsapp-1', 'the quota is 65 GB'),
        ];
        const result = await search(entries, { query: 'quota', sourceEnv });
        expect(shown(result)).toEqual(
          shown(await search(entries, { query: 'quota' })),
        );
        expect(shown(result)).toEqual(['reply-1', 'whatsapp-1']);
        expect(result).toContain(
          `Ignored sourceEnv ${JSON.stringify(sourceEnv)}`,
        );
        expect(result).toContain('Found: "slack", "whatsapp"');
      },
    );

    it.each([
      ['Slack', 'slack'],
      ['SLACK', 'slack'],
      [' slack ', 'slack'],
      ['team-chat', 'Team-Chat'],
    ])(
      'matches the environment name without regard to case or outer spaces (%j for %j)',
      async (sourceEnv, platform) => {
        const entries = [
          whatsapp('whatsapp-1', 'the quota is 65 GB'),
          from(platform)('named-1', 'the quota meeting moved'),
        ];
        const match = await search(entries, { query: 'quota', sourceEnv });
        expect(shown(match)).toEqual(['named-1']);
        expect(match).not.toContain('Ignored sourceEnv');
        const miss = await search(entries, { query: '65 GB', sourceEnv });
        expect(shown(miss)).toEqual(['whatsapp-1']);
        expect(miss).toContain('No match in sourceEnv');
        expect(miss).not.toContain('Ignored sourceEnv');
      },
    );

    it('keeps other environments hidden but counts them when the named one matches', async () => {
      const result = await search(
        [
          whatsapp('whatsapp-1', 'the quota is 65 GB'),
          slack('slack-1', 'the quota meeting moved'),
          from('mail')('mail-1', 'quota report'),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['slack-1']);
      expect(result).toContain(
        '2 more matches in other sources: "whatsapp", "mail"',
      );
      expect(result).not.toContain('whatsapp-1');
      expect(result).not.toContain('No match');
    });

    it('treats a message with several environments as part of each', async () => {
      const entries = [from('slack', 'whatsapp')('both-1', 'the quota')];
      for (const sourceEnv of ['slack', 'whatsapp']) {
        const result = await search(entries, { query: 'quota', sourceEnv });
        expect(shown(result)).toEqual(['both-1']);
        expect(result).not.toContain('sourceEnv');
      }
    });

    it('shows replies, which carry no environment, after the named matches', async () => {
      const result = await search(
        [
          reply('reply-1', 'I raised the quota'),
          slack('slack-1', 'please raise the quota'),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['slack-1', 'reply-1']);
      expect(result).not.toContain('other sources');
    });

    it('does not let a matching reply hide another environment', async () => {
      const result = await search(
        [
          reply('reply-1', 'noted the quota'),
          whatsapp('whatsapp-1', 'the quota is 65 GB'),
          slack('slack-1', 'lunch at noon'),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['reply-1', 'whatsapp-1']);
    });

    it('does not let newer replies push out the named match', async () => {
      const result = await search(
        [
          ...many(25, reply, 'reply', 'quota'),
          whatsapp('whatsapp-1', 'quota'),
          slack('slack-1', 'quota'),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toHaveLength(20);
      expect(shown(result)[0]).toBe('slack-1');
      expect(result).toContain(
        '7 more matches in other sources: messages without a source, "whatsapp"',
      );
    });

    it('reaches the named environment behind many newer matches elsewhere', async () => {
      const result = await search(
        [...many(30, whatsapp, 'whatsapp', 'quota'), slack('slack-1', 'quota')],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['slack-1']);
      expect(result).toContain('30 more matches in other sources: "whatsapp"');
      expect(continuation(result)).toBeNull();
    });

    it.each(['slack', 'default'])(
      'pages through matches elsewhere without gaps or repeats (%s)',
      async (sourceEnv) => {
        const entries = [
          slack('slack-1', 'lunch'),
          ...many(50, whatsapp, 'whatsapp', 'quota'),
        ];
        const pages: string[] = [];
        let input: Record<string, unknown> | null = {
          query: 'quota',
          sourceEnv,
        };
        while (input && pages.length < 5) {
          pages.push(await search(entries, input));
          input = continuation(pages.at(-1) ?? '');
        }
        expect(pages.map((page) => shown(page).length)).toEqual([20, 20, 10]);
        expect(pages.flatMap(shown)).toEqual(ids(entries.slice(1)));
      },
    );

    it('stops after 20 named matches and continues in the same environment', async () => {
      const entries = many(25, slack, 'slack', 'quota');
      const first = await search(entries, {
        query: 'quota',
        after: '2026-01-01T00:00:00.000Z',
        sourceEnv: 'slack',
      });
      expect(continuation(first)).toEqual({
        query: 'quota',
        after: '2026-01-01T00:00:00.000Z',
        sourceEnv: 'slack',
        offset: 20,
      });
      const second = await search(entries, continuation(first) ?? {});
      expect([...shown(first), ...shown(second)]).toEqual(ids(entries));
    });

    it('keeps an environment that only older messages have for the next page', async () => {
      const entries = [
        ...many(100, whatsapp, 'whatsapp', 'lunch'),
        whatsapp('whatsapp-old', 'quota'),
        slack('slack-old', 'quota'),
      ];
      const first = await search(entries, {
        query: 'quota',
        sourceEnv: 'slack',
      });
      expect(shown(first)).toEqual([]);
      expect(continuation(first)).toMatchObject({
        sourceEnv: 'slack',
        offset: 100,
      });
      const second = await search(entries, continuation(first) ?? {});
      expect(shown(second)).toEqual(['slack-old']);
    });

    it('does not call an environment unknown when no searched message names one', async () => {
      const result = await search(
        [
          reply('reply-1', 'the quota is saved'),
          { id: 'unlabelled-1', text: 'quota' },
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      expect(shown(result)).toEqual(['reply-1', 'unlabelled-1']);
      expect(result).not.toContain('Ignored sourceEnv');
    });

    it('says only that nothing matched when no environment has a match', async () => {
      const entries = [slack('slack-1', 'lunch'), whatsapp('whatsapp-1', 'hi')];
      const plain =
        'No match in scanned evidence. This is not proof of absence.';
      expect(
        await search(entries, { query: 'quota', sourceEnv: 'slack' }),
      ).toBe(plain);
      expect(await search([], { query: 'quota', sourceEnv: 'slack' })).toBe(
        plain,
      );
      const invented = await search(entries, {
        query: 'quota',
        sourceEnv: 'default',
      });
      expect(invented).toContain('Ignored sourceEnv "default"');
      expect(invented).toContain(plain);
    });

    it('adds no notes or labels to a search without an environment', async () => {
      const result = await search(
        [
          slack('slack-1', 'the quota'),
          whatsapp('whatsapp-1', 'quota'),
          reply('reply-1', 'quota'),
        ],
        { query: 'quota' },
      );
      expect(result).toBe(
        'source "slack-1"\n¦the quota\n\nsource "whatsapp-1"\n¦quota\n\nsource "reply-1"\n¦quota',
      );
    });

    it.each([
      ['older messages are not searched yet', 101, {}],
      ['newer messages were on an earlier page', 3, { offset: 1 }],
      ['a time filter is set', 3, { after: '2026-01-01T00:00:00.000Z' }],
      ['a message is unreadable', 3, {}, 'whatsapp-1'],
    ])(
      'does not call an environment ignored when %s',
      async (_reason, count, input, unreadable?: string) => {
        const entries = many(count, whatsapp, 'whatsapp', 'quota');
        const result = await search(
          entries,
          { query: 'quota', sourceEnv: 'slack', ...input },
          unreadable,
        );
        expect(shown(result).length).toBeGreaterThan(0);
        expect(result).not.toContain('Ignored sourceEnv');
        expect(result).toContain(
          'No message from sourceEnv "slack" in this part of the evidence; other parts may have one. Found: "whatsapp".',
        );
        expect(result).toContain('NOT from "slack"');
      },
    );

    it.each(['slack', 'default', 'whatsapp', undefined])(
      'pages through long matches without cutting a result (%s)',
      async (sourceEnv) => {
        const text = `${'x\n'.repeat(300)} quota ${'x\n'.repeat(300)}`;
        const entries = [
          slack('slack-1', 'lunch'),
          ...many(50, whatsapp, `whatsapp-${'w'.repeat(100)}`, text),
        ];
        const pages: string[] = [];
        let input: Record<string, unknown> | null = {
          query: 'quota',
          sourceEnv,
        };
        while (input && pages.length < 10) {
          pages.push(await search(entries, input));
          input = continuation(pages.at(-1) ?? '');
        }
        expect(pages.join()).not.toContain('[Result bounded');
        expect(pages.flatMap(shown)).toEqual(ids(entries.slice(1)));
      },
    );

    it('keeps the named matches and counts the replies that do not fit', async () => {
      const long = `${'x'.repeat(500)} quota ${'x'.repeat(500)}`;
      const result = await search(
        [
          ...many(40, reply, `reply-${'r'.repeat(300)}`, long),
          ...many(3, slack, 'slack', long),
        ],
        { query: 'quota', sourceEnv: 'slack' },
      );
      const visible = shown(result);
      expect(result).not.toContain('[Result bounded');
      expect(visible.slice(0, 3)).toEqual(['slack-0', 'slack-1', 'slack-2']);
      expect(visible.length).toBeGreaterThan(3);
      expect(result).toContain(
        `${43 - visible.length} more matches in other sources: messages without a source`,
      );
    });

    it.each([
      ['short', 'quota'],
      ['long', `${'x\n'.repeat(300)} quota ${'x\n'.repeat(300)}`],
    ])(
      'says where to continue for replies that a full page leaves out (%s)',
      async (_length, text) => {
        const entries = [
          ...many(3, whatsapp, 'whatsapp', 'lunch'),
          ...many(3, reply, 'reply-new', text),
          ...many(30, slack, 'slack', text),
          ...many(2, reply, 'reply-old', text),
        ];
        const pages = await searchAllPages(entries, {
          query: 'quota',
          before: '2026-12-01T00:00:00.000Z',
          sourceEnv: 'slack',
        });
        expect(pages.flatMap(shown)).toEqual(
          ids(entries).filter((id) => /^slack|^reply-old/.test(id)),
        );
        expect(pages[0]).toContain('3 more matches in other sources');
        expect(pages.slice(1).join()).not.toContain('in other sources');
        const rest = withoutEnvironment(pages[0] ?? '');
        expect(rest).toEqual({
          query: 'quota',
          before: '2026-12-01T00:00:00.000Z',
          offset: 3,
        });
        const unfiltered = await searchAllPages(entries, rest ?? {});
        expect(unfiltered.join()).not.toContain('[Result bounded');
        expect(unfiltered.flatMap(shown)).toEqual(ids(entries.slice(3)));
      },
    );

    it('counts each match that is left out on one page only', async () => {
      const text = `${'x\n'.repeat(300)} quota ${'x\n'.repeat(300)}`;
      const entries = Array.from({ length: 30 }, (_, index) => [
        slack(`slack-${index}`, text),
        whatsapp(`whatsapp-${index}`, text),
      ]).flat();
      const pages = await searchAllPages(entries, {
        query: 'quota',
        sourceEnv: 'slack',
      });
      const counts = pages.map((page) =>
        Number(/^(\d+) more match/m.exec(page)?.[1]),
      );
      expect(shown(pages[0] ?? '').length).toBeLessThan(20);
      expect(pages.flatMap(shown)).toHaveLength(30);
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(30);
    });

    it.each(['slack', 'whatsapp', undefined])(
      'spends the last of the budget on the match, not on notes (%s)',
      async (sourceEnv) => {
        const result = await search(
          [
            ...many(3, slack, 'slack', 'lunch'),
            ...many(2, whatsapp, 'whatsapp', `quota ${'x\n'.repeat(300)}`),
          ],
          { query: 'quota', sourceEnv },
          undefined,
          400,
        );
        expect(result.length).toBeLessThanOrEqual(400);
        expect(result).toMatch(/^source "whatsapp-0".*\n¦quota x\n/);
        expect(result).toContain('[Result bounded');
      },
    );

    it.each(['slack', 'default', undefined])(
      'never cuts a note or the continuation in the middle (%s)',
      async (sourceEnv) => {
        const query = `quota ${'q'.repeat(180)}`;
        const entries = [
          ...many(3, reply, 'reply-new', query),
          ...many(5, slack, 'slack', query),
          whatsapp('whatsapp-1', query),
        ];
        const first = sourceEnv === 'slack' ? 'slack-0' : 'reply-new-0';
        let continued = 0;
        let single = 0;
        for (let left = 300; left <= 3000; left += 50) {
          const result = await search(
            entries,
            { query, sourceEnv },
            undefined,
            left,
          );
          expect(result.length).toBeLessThanOrEqual(left);
          expect(shown(result)[0]).toBe(first);
          const next = continuation(result);
          expect(next !== null).toBe(result.includes('Search continuation'));
          expect(withoutEnvironment(result) !== null).toBe(
            result.includes('more match'),
          );
          const complete =
            shown(result).length === entries.length ||
            withoutEnvironment(result) !== null;
          // Otherwise, the result says that matches are missing.
          if (!next && !complete) expect(result).toContain('[Result bounded');
          // A continuation never skips matches that no note mentions.
          if (next && sourceEnv === 'slack')
            expect(result).toContain('more matches in other sources');
          if (next) continued++;
          if (next && shown(result).length === 1 && !result.includes('[Result'))
            single++;
        }
        expect(continued).toBeGreaterThan(5);
        expect(single).toBeGreaterThan(0);
      },
    );

    it.each([
      ['another environment', 'slack', 'whatsapp'],
      ['a long invented name', 'n'.repeat(190), 'whatsapp'],
      ['the named environment', 'whatsapp', 'whatsapp'],
      ['no environment', undefined, 'whatsapp'],
    ])(
      'shows the searched text and every line that fits, for any budget (%s)',
      async (_case, sourceEnv, platform) => {
        const text = `${'a\n'.repeat(75)}quota 65 GB`;
        const notice = '\n[Result bounded; evidence may be incomplete.]';
        const entries = [
          reply('reply-1', text),
          // Its text is longer than one search reads.
          { ...from(platform)('match-1', text), nextOffset: 60000 },
          from(platform)('match-2', text),
          slack('slack-1', 'lunch'),
        ];
        const run = (left?: number) =>
          search(entries, { query: 'quota 65 GB', sourceEnv }, undefined, left);
        // Every line that a page with one match can have.
        let lines: string[] = [];
        for (let left = 1500; !lines.length && left > 0; left -= 25) {
          const result = await run(left);
          if (shown(result).length === 1 && !result.includes('[Result bounded'))
            lines = result
              .split('\n\n')
              .filter((part) => !/^source/.test(part));
        }
        expect(lines.length).toBeGreaterThan(0);
        const leftOut = lines.find((line) => line.includes('in other sources'));
        // The lines in order of importance: notes, continuation, other sources.
        const order = [
          ...lines.filter((line) => /sourceEnv/.test(line) && !/^S/.test(line)),
          ...lines.filter((line) => line.startsWith('Search continuation')),
          ...lines.filter((line) => /^So(me|urce)/.test(line)),
        ];
        expect([...order].sort()).toEqual([...lines].sort());
        for (let left = 110; left <= 1100; left += 11) {
          const result = await run(left);
          expect(result.length).toBeLessThanOrEqual(left);
          expect(shown(result).length).toBeGreaterThan(0);
          expect(result).toContain('¦quota 65 GB');
          if (!result.includes('[Result bounded')) continue;
          const parts = result.replace(notice, '').split('\n\n');
          for (const part of parts.slice(1)) expect(lines).toContain(part);
          for (const line of order.filter((line) => !parts.includes(line))) {
            // Only the note about left-out matches may hold back a line: the
            // continuation would skip these matches without it.
            const heldBack =
              line.startsWith('Search continuation') &&
              leftOut !== undefined &&
              !parts.includes(leftOut);
            // Less important lines must not take the space of this one.
            const used = [
              parts[0],
              ...order
                .slice(0, order.indexOf(line))
                .filter((other) => parts.includes(other)),
              line,
            ].join('\n\n').length;
            if (!heldBack) expect(used + notice.length).toBeGreaterThan(left);
          }
        }
      },
    );

    // The letter "İ" has two characters in lower case, which moves positions.
    it.each([
      ['before the text', `${'İ'.repeat(400)} Quota 65 GB`, 'quota 65 gb'],
      ['in the text', `${'x'.repeat(200)} at İzmİr now`, 'at İZMİR now'],
      ['after the text', `${'x'.repeat(200)} Quota 65 GB İİİ`, 'quota 65 gb'],
      ['not in the text', `${'ß😀'.repeat(99)} Quota 65 GB`, 'quota 65 gb'],
    ])(
      'shows the searched text when letters that grow in lower case are %s',
      async (_place, text, query) => {
        const hit = /Quota 65 GB|at İzmİr now/.exec(text)?.[0];
        const entries = [whatsapp('whatsapp-1', text)];
        for (const sourceEnv of ['whatsapp', undefined])
          for (const left of [undefined, 110])
            expect(
              await search(entries, { query, sourceEnv }, undefined, left),
            ).toContain(hit);
        // With the smallest budget, the match starts and ends at this text.
        expect(await search(entries, { query }, undefined, 110)).toBe(
          `source "whatsapp-1"\n¦${hit}\n[Result bounded; evidence may be incomplete.]`,
        );
      },
    );

    it('knows the environment of a message that is only partly searched', async () => {
      const fixture = await createActivityFixture();
      try {
        const context = (sourceEnv: string) => ({
          type: 'data-context',
          data: { sourceEnv, envType: 'chat', metadata: {}, content: [] },
        });
        await fixture.sync([
          {
            id: 'long',
            role: 'user',
            parts: [
              ...Array.from({ length: 200 }, (_, index) => ({
                type: 'text',
                text: `quota ${index} ${'note '.repeat(80)}`,
              })),
              context('mail'),
            ],
          },
          {
            id: 'short',
            role: 'user',
            parts: [{ type: 'text', text: 'lunch' }, context('slack')],
          },
        ] as never);
        const h = setup();
        h.activities.manifest.mockImplementation((() =>
          fixture.activities.manifest()) as never);
        h.activities.readPage.mockImplementation(((
          ...args: Parameters<typeof fixture.activities.readPage>
        ) => fixture.activities.readPage(...args)) as never);
        await call(tools(h.extension), 'recallFromMemory', {
          question: 'Recall',
        });
        const find = async (sourceEnv: string) =>
          String(
            await call(tools(h.reader()), 'searchHistory', {
              query: 'quota',
              offset: 0,
              sourceEnv,
            }),
          );
        const mail = await find('mail');
        expect(mail).toContain('Source continuation: readHistory');
        expect(shown(mail)).toHaveLength(1);
        expect(mail).not.toContain('sourceEnv "mail"');
        expect(await find('teams')).toContain(
          'Ignored sourceEnv "teams": no searched message has it. Found: "slack", "mail".',
        );
      } finally {
        await fixture.close();
      }
    });
  });

  it('validates section/reference selections and automatically selects their parents', async () => {
    const h = setup();
    h.source.snapshot.mockResolvedValue([
      { id: 'Ada', sections: { Work: [] } },
    ] as never);
    h.skills.snapshot.mockResolvedValue([
      { id: 'deploy', references: ['flags'] },
    ] as never);
    h.skills.readReference.mockReturnValue('Flags' as never);
    h.child.waitForIdle.mockImplementationOnce(async () => {
      const set = tools(h.reader());
      await expect(
        call(set, 'answerRecall', {
          answer: 'Owner',
          entitySections: [{ entity: 'Ada', section: 'invented' }],
        }),
      ).resolves.toHaveProperty('error');
      await expect(
        call(set, 'answerRecall', {
          answer: 'Owner',
          skillReferences: [{ skill: 'deploy', reference: '../secret' }],
        }),
      ).resolves.toHaveProperty('error');
      await call(set, 'answerRecall', {
        answer: 'Owner',
        entitySections: [{ entity: 'Ada', section: 'Work' }],
        skillReferences: [{ skill: 'deploy', reference: 'flags' }],
      });
      return true;
    });
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Owner?' }),
    ).resolves.toMatchObject({
      entities: ['Ada'],
      skills: ['deploy'],
      entitySections: [{ entity: 'Ada', section: 'Work' }],
      skillReferences: [{ skill: 'deploy', reference: 'flags' }],
    });
  });

  it('inherits the same compact facts, identities, catalogue deltas and skill diffs as main context', async () => {
    const h = setup();
    const entity = JSON.stringify({
      version: 1,
      kind: 'entity',
      title: 'Ada',
      tags: ['people/humans', 'people/bots'],
      linkedIdentities: [
        {
          server: 'github',
          match: { repositoryId: '123', subjectNodeId: 'PR_123' },
        },
      ],
      body: 'Owns deployment',
      sections: ['Work', 'Details'],
    });
    const skill = (last: string) =>
      JSON.stringify({
        version: 1,
        kind: 'skill',
        title: 'test',
        body: `${'Stable instruction\n'.repeat(30)}${last}`,
        sections: [],
      });
    h.messages[0]!.parts = [
      {
        type: 'data-loadedMemories',
        data: {
          'extensions/io.stagewise/memory/entities/Ada.md': entity,
          'skills/test/SKILL.md': skill('Old'),
        },
      },
      {
        type: 'data-availableSkills',
        data: [
          { name: 'test', description: 'Old description' },
          { name: 'stable', description: 'Same' },
          { name: 'gone', description: 'Deleted' },
        ],
      },
    ] as never;
    h.messages.push({
      id: 'next',
      role: 'assistant',
      parts: [
        {
          type: 'data-loadedMemories',
          data: {
            'extensions/io.stagewise/memory/entities/Ada.md': entity,
            'skills/test/SKILL.md': skill('New'),
          },
        },
        {
          type: 'data-availableSkills',
          data: [
            { name: 'test', description: 'Updated description' },
            { name: 'stable', description: 'Same' },
            { name: 'new', description: 'New skill' },
          ],
        },
      ] as never,
    });
    await call(tools(h.extension), 'recallFromMemory', {
      question: 'Recall formatting',
    });
    const sent = (
      h.child.inbox.sendMessage.mock.calls as unknown[][]
    )[0]?.[0] as ExtendedUIMessage;
    const text = sent.parts
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n');
    expect(text).toContain(
      '# memory\nentity: Ada\ntags: |\n  - people/humans\n  - people/bots',
    );
    expect(text).toContain('facts: |\n~ Owns deployment');
    expect(text).toContain(
      'linkedIdentities: |\n  - server: github\n    match:\n      repositoryId: "123"\n      subjectNodeId: PR_123',
    );
    expect(text).toContain('additionalSections: |\n  - Work\n  - Details');
    expect(text).not.toContain('title="Ada"');
    expect(text).not.toContain('&quot;');
    expect(text).toContain('# skill-update\nskill: test\npatch: |');
    expect(text).toContain('~ -Old\n~ +New');
    const delta = text
      .split('# available-skills-change\n')[1]
      ?.split('\n\n')[0];
    expect(delta).toContain('| new | New skill |');
    expect(delta).toContain('| test | Updated description |');
    expect(delta).toContain('removed: |\n  - gone');
    expect(delta).not.toContain('stable');
  });
  it('waits for answerRecall, inherits main memory, and automatically closes its isolated child', async () => {
    const h = setup();
    expect(Object.keys(tools(h.extension))).toEqual(['recallFromMemory']);
    await expect(
      call(tools(h.extension), 'recallFromMemory', {
        question: 'Who owns deployment?',
      }),
    ).resolves.toEqual({
      answer: 'Ada owns deployment.',
      entities: [],
      skills: [],
      entitySections: [],
      skillReferences: [],
    });
    expect(h.options()).toMatchObject({
      name: 'memory-recall',
      modelPurpose: 'memory',
      fallbackModelPurposes: ['chat'],
      firstMessageIsTask: true,
    });
    expect(h.child.inbox.sendMessage.mock.calls[0]).toBeDefined();
    const sent = (
      h.child.inbox.sendMessage.mock.calls as unknown[][]
    )[0]?.[0] as ExtendedUIMessage;
    expect(JSON.stringify(sent)).toContain('Owns deployment');
    expect(JSON.stringify(sent)).toContain('# memory');
    expect(JSON.stringify(sent)).toContain('Who owns deployment?');
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('loads the configured name and timezone-aware time as isolated extensions', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    const factories = h.options().extensions;
    expect(factories.map(({ identifier }) => identifier)).toContain(
      'io.stagewise/name-loader',
    );
    expect(factories.map(({ identifier }) => identifier)).toContain(
      'io.stagewise/time',
    );
    const deps = makeDeps({
      config: { get: () => ({ officialName: '  Recall Agent  ' }) } as never,
    });
    const time = factories
      .find(({ identifier }) => identifier === 'io.stagewise/time')
      ?.create(deps);
    const context = time?.getProvisionalStepContext?.([], {} as never);
    expect(JSON.stringify(context)).toContain('Europe/Berlin');
    expect(Object.keys(time?.getTools?.({} as never) ?? {})).toEqual([
      'getTime',
    ]);
  });

  it('exposes only read capabilities and a terminal answer tool', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', {
      question: 'Find evidence',
    });
    const set = tools(h.reader());
    expect(Object.keys(set).sort()).toEqual(
      [
        'answerRecall',
        'listEntities',
        'readEntity',
        'listSkills',
        'readSkill',
        'searchHistory',
        'listHistory',
        'readHistory',
        'listRecentHistory',
        'listHistoryNeighbors',
      ].sort(),
    );
    await call(set, 'searchHistory', { query: 'deploy', offset: 0 });
    expect(h.activities.manifest).toHaveBeenCalled();
    expect(h.activities.readPage).toHaveBeenCalledWith(
      'source-1',
      expect.objectContaining({ view: expect.any(Function) }),
    );
    await call(set, 'readEntity', { id: 'missing', sections: [] });
    expect(h.source.snapshot).toHaveBeenCalled();
    expect(await call(set, 'answerRecall', { answer: 'duplicate' })).toEqual({
      accepted: false,
    });
  });

  it('renders memory reads like inherited context while retaining evidence and hiding editing metadata', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    h.source.snapshot.mockResolvedValue([
      {
        id: 'Ada',
        frontmatter: { Tags: ['people'], LinkedIdentities: [] },
        sections: {
          General: [
            {
              text: 'Leads design',
              sources: [{ label: 'Evidence', id: 'source-1' }],
              history: [
                {
                  text: 'Designed icons',
                  sources: [{ label: 'Earlier', id: 'source-0' }],
                },
              ],
            },
          ],
          Role: [{ text: 'Owns roadmap', sources: [], history: [] }],
        },
      },
    ] as never);
    const set = tools(h.reader());
    const general = await call(set, 'readEntity', { id: 'Ada', sections: [] });
    expect(general).toContain('# memory\nentity: Ada\ntags: |\n  - people');
    expect(general).toContain('additionalSections: |\n  - Role');
    expect(general).toContain('facts: |\n~ - Leads design');
    expect(general).not.toContain('source-1');
    expect(general).not.toContain('Designed icons');
    const evidence = await call(set, 'readEntity', {
      id: 'Ada',
      sections: [],
      evidence: true,
    });
    expect(evidence).toContain('Leads design [Evidence](history:source-1)');
    expect(evidence).toContain(
      'was: Designed icons [Earlier](history:source-0)',
    );
    expect(general).not.toContain('revision');
    expect(general).not.toContain('Owns roadmap');
    const detailed = await call(set, 'readEntity', {
      id: 'Ada',
      sections: ['Role'],
    });
    expect(detailed).toContain(
      '# memory-detail\nentity: Ada\nsection: Role\nfacts: |\n~ - Owns roadmap',
    );
    h.skills.snapshot.mockResolvedValue([
      {
        id: 'learning/deploy',
        description: 'Deploying',
        body: 'Push first',
        references: ['flags'],
        metadata: { internal: true },
      },
    ] as never);
    const skill = await call(set, 'readSkill', { skill: 'learning/deploy' });
    expect(skill).toContain(
      '# skill\nskill: learning/deploy\ndescription: |\n~ Deploying\ncontent: |\n~ Push first',
    );
    expect(skill).not.toContain('metadata');
    expect(skill).toContain('References (readSkill with reference): flags');
    expect(skill).not.toContain('loadSkill');
    h.skills.readReference.mockReturnValue('Use --dry-run' as never);
    expect(
      await call(set, 'readSkill', {
        skill: 'learning/deploy',
        reference: 'flags',
      }),
    ).toBe(
      '# skill-reference\nskill: learning/deploy\nreference: flags\ncontent: |\n~ Use --dry-run',
    );
  });

  it('returns supporting entity and skill IDs, deduplicating and validating them before finishing', async () => {
    const h = setup();
    h.source.snapshot.mockResolvedValue([{ id: 'Ada' }] as never);
    h.skills.snapshot.mockResolvedValue([{ id: 'learning/deploy' }] as never);
    h.child.waitForIdle.mockImplementationOnce(async () => {
      const set = tools(h.reader());
      expect(
        await call(set, 'answerRecall', {
          answer: 'Unknown',
          entities: ['invented'],
        }),
      ).toEqual({ error: 'Unknown entity IDs', entities: ['invented'] });
      expect(
        await call(set, 'answerRecall', {
          answer: 'Unknown',
          skills: ['invented'],
        }),
      ).toEqual({ error: 'Unknown skill IDs', skills: ['invented'] });
      expect(
        await call(set, 'answerRecall', {
          answer: 'Owns deployment.',
          entities: ['Ada', 'Ada'],
          skills: ['learning/deploy', 'learning/deploy'],
        }),
      ).toEqual({ accepted: true });
      return true;
    });
    expect(
      await call(tools(h.extension), 'recallFromMemory', {
        question: 'Who owns deployment?',
      }),
    ).toEqual({
      answer: 'Owns deployment.',
      entities: ['Ada'],
      skills: ['learning/deploy'],
      entitySections: [],
      skillReferences: [],
    });
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('preserves search matches and scans later sources after a read failure', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    h.activities.manifest.mockResolvedValue([
      { id: 'last', bytes: 100 },
      { id: 'broken', bytes: 100 },
      { id: 'first', bytes: 100 },
    ]);
    h.activities.readPage.mockImplementation(async (id?: string) => {
      if (id === 'broken') throw new Error('unavailable');
      return {
        text: 'deployment evidence',
        scannedBytes: 100,
        truncated: false,
      };
    });
    const result = await call(tools(h.reader()), 'searchHistory', {
      query: 'deployment',
      offset: 0,
    });
    expect(result).toContain('source "first"');
    expect(result).toContain('source "last"');
    expect(result).toContain('unavailable or only partly searched');
    expect((result as string).indexOf('first')).toBeLessThan(
      (result as string).indexOf('last'),
    );
  });

  it.each(['caller', 'deadline'] as const)(
    'closes the child immediately on %s cancellation',
    async (kind) => {
      vi.useFakeTimers();
      try {
        const h = setup();
        const abort = new AbortController();
        let release!: (idle: boolean) => void;
        h.child.waitForIdle.mockImplementation(
          () =>
            new Promise<boolean>((resolve) => {
              release = resolve;
            }),
        );
        const pending = call(
          tools(h.extension),
          'recallFromMemory',
          { question: 'Recall' },
          abort.signal,
        );
        await vi.advanceTimersByTimeAsync(0);
        if (kind === 'caller') abort.abort();
        else await vi.advanceTimersByTimeAsync(300_000);
        expect(h.child.close).toHaveBeenCalledOnce();
        release(false);
        await pending;
        expect(h.child.close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('stops after eight exploration and two finalization generations without fabricating an answer', async () => {
    const h = setup();
    h.child.waitForIdle.mockImplementation(async () => {
      await h.reader().onStepComplete?.({
        generation: {},
        shouldContinue: true,
      } as StepCompleteEvent);
      expect(h.child.close).not.toHaveBeenCalled();
      if (h.child.waitForIdle.mock.calls.length >= RECALL_LIMITS.steps)
        expect(Object.keys(tools(h.reader()))).toEqual(['answerRecall']);
      return false;
    });
    expect(
      await call(tools(h.extension), 'recallFromMemory', {
        question: 'Recall',
      }),
    ).toHaveProperty('error');
    expect(h.child.waitForIdle).toHaveBeenCalledTimes(
      RECALL_LIMITS.steps + RECALL_LIMITS.finalSteps,
    );
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('forces plain-text helper steps to continue until an answer tool call', async () => {
    const h = setup();
    h.child.waitForIdle.mockImplementationOnce(async () => {
      const event = {
        generation: {},
        shouldContinue: false,
        forceNextStep: false,
      } as StepCompleteEvent;
      await h.reader().onStepComplete?.(structuredClone(event));
      expect(event.forceNextStep).toBe(false);
      expect(h.readerInbox.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'user' }),
        expect.anything(),
      );
      await call(tools(h.reader()), 'answerRecall', { answer: 'Done' });
      return true;
    });
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
    ).resolves.toEqual({
      answer: 'Done',
      entities: [],
      skills: [],
      entitySections: [],
      skillReferences: [],
    });
  });

  it('keeps oversized text, tool and event evidence available to the history pager', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', {
      question: 'Find tail',
    });
    await call(tools(h.reader()), 'readHistory', { id: 'source-1', offset: 0 });
    const options = (h.activities.readPage.mock.calls as unknown[][]).at(
      -1,
    )?.[1] as unknown as { view: (messages: ExtendedUIMessage[]) => string };
    const long = 'x'.repeat(70000) + 'TAIL_EVIDENCE';
    const rendered = JSON.stringify(
      options.view([
        { id: 'large', role: 'user', parts: [{ type: 'text', text: long }] },
      ]),
    );
    expect(rendered).toContain('TAIL_EVIDENCE');
    expect(rendered.length).toBeGreaterThan(70000);
    const fixture = await createActivityFixture();
    try {
      const source = await fixture.append(long, 'user');
      let offset = 0;
      let evidence = '';
      for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
        const page = await fixture.activities.readPage(source.id, {
          offset,
          limit: 12000,
          maxBytes: 2000000,
          view: options.view as never,
        });
        expect(page).not.toBeNull();
        expect(page?.truncated).toBe(false);
        evidence += page!.text;
        if (page!.nextOffset === null) break;
        offset = page!.nextOffset;
      }
      expect(evidence).toContain(long);
    } finally {
      await fixture.close();
    }
  });

  it('repeatedly resumes unanswered idle sessions, including rejected answers', async () => {
    const h = setup();
    h.child.waitForIdle.mockImplementation(async () => {
      const attempt = h.child.waitForIdle.mock.calls.length;
      expect(h.child.close).not.toHaveBeenCalled();
      if (attempt === 2)
        expect(
          await call(tools(h.reader()), 'answerRecall', {
            answer: 'Unverified',
            entities: ['missing'],
          }),
        ).toHaveProperty('error');
      if (attempt === 4)
        await call(tools(h.reader()), 'answerRecall', { answer: 'Done' });
      return true;
    });
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
    ).resolves.toEqual({
      answer: 'Done',
      entities: [],
      skills: [],
      entitySections: [],
      skillReferences: [],
    });
    expect(h.child.inbox.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.readerInbox.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('cancels and closes a running child when the caller aborts', async () => {
    const h = setup();
    const abort = new AbortController();
    h.child.waitForIdle.mockImplementationOnce(async () => {
      abort.abort();
      return false;
    });
    await expect(
      call(
        tools(h.extension),
        'recallFromMemory',
        { question: 'Recall' },
        abort.signal,
      ),
    ).resolves.toEqual({ error: 'Recall cancelled' });
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('shares main-session memories with a consult-owned recall extension', async () => {
    const h = setup();
    const consult = h.recall.extension.create(
      makeDeps({
        getHistory: () => [],
        createChildSession: h.deps.createChildSession,
      }),
    );
    await call(tools(consult), 'recallFromMemory', {
      question: 'Consult question',
    });
    expect(JSON.stringify(h.child.inbox.sendMessage.mock.calls)).toContain(
      'Owns deployment',
    );
    h.detach();
    await expect(
      call(tools(consult), 'recallFromMemory', { question: 'Again' }),
    ).resolves.toEqual({ error: 'Memory source unavailable' });
  });

  it('reads user text and tool evidence with the recall projection, not the learning view', async () => {
    const h = setup();
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    await call(tools(h.reader()), 'readHistory', { id: 'source-1', offset: 0 });
    const options = (h.activities.readPage.mock.calls as unknown[][]).at(
      -1,
    )?.[1] as { view: (messages: ExtendedUIMessage[]) => unknown };
    const projected = JSON.stringify(
      options.view([
        {
          id: 'evidence',
          role: 'user',
          parts: [{ type: 'text', text: 'Original user evidence' }],
        },
      ]),
    );
    expect(projected).toContain('Original user evidence');
  });

  it('reports partially searched sources and their continuation offsets', async () => {
    const h = setup();
    h.activities.readPage.mockResolvedValue({
      text: 'No matching text',
      scannedBytes: 70000,
      truncated: false,
      nextOffset: 60000,
    } as never);
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    const result = await call(tools(h.reader()), 'searchHistory', {
      query: 'absent',
      offset: 0,
    });
    expect(result).toContain('not proof of absence');
    expect(result).toContain('readHistory {"id":"source-1","offset":60000}');
  });

  it('paginates the entire retained history manifest beyond 200 sources', async () => {
    const h = setup();
    h.activities.manifest.mockResolvedValue(
      Array.from({ length: 350 }, (_, index) => ({
        id: `source-${index}`,
        bytes: 100,
      })),
    );
    await call(tools(h.extension), 'recallFromMemory', { question: 'Recall' });
    const result = await call(tools(h.reader()), 'searchHistory', {
      query: 'absent',
      offset: 200,
    });
    expect(result).toContain('"offset":300');
    expect(h.activities.readPage).toHaveBeenCalledTimes(100);
    expect(h.activities.readPage).toHaveBeenCalledWith(
      'source-149',
      expect.any(Object),
    );
  });

  it('closes pending helpers when the caller extension shuts down', async () => {
    const h = setup();
    h.child.waitForIdle.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return false;
    });
    const operation = call(tools(h.extension), 'recallFromMemory', {
      question: 'Recall',
    });
    await vi.waitFor(() => expect(h.child.waitForIdle).toHaveBeenCalled());
    await h.extension.onClose?.();
    await expect(operation).resolves.toEqual({ error: 'Recall cancelled' });
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('closes a helper that terminates without answering', async () => {
    const h = setup();
    h.child.getSessionInfo.mockReturnValue({ status: 'terminated' });
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
    ).resolves.toHaveProperty('error');
    expect(h.child.close).toHaveBeenCalledOnce();
  });

  it('does not let stale detach callbacks remove a replacement source', async () => {
    const h = setup();
    h.recall.attachSource(h.source);
    h.detach();
    // Reattaching the same handle is intentionally the same owner; a new source is distinct.
    h.recall.attachSource({ ...h.source });
    h.detach();
    await expect(
      call(tools(h.extension), 'recallFromMemory', { question: 'Recall' }),
    ).resolves.toHaveProperty('answer');
  });
});

describe('the question being answered is not evidence', () => {
  const message = (
    id: string,
    role: 'user' | 'assistant',
    ...types: string[]
  ) =>
    ({
      id,
      role,
      parts: types.map((type) => ({ type, text: id })),
    }) as unknown as ExtendedUIMessage;
  const sourceId = (messageId: string, ordinal: number) =>
    `history:${Buffer.from(JSON.stringify([ordinal, 'instance', messageId])).toString('base64url')}`;

  /** Stores `stored` (oldest first) and asks from a session whose live window is `window`. */
  async function ask(
    stored: string[],
    window: ExtendedUIMessage[],
    extension?: (h: ReturnType<typeof setup>) => Extension,
  ) {
    const h = setup();
    const sources = stored.map((id, ordinal) => ({
      id: sourceId(id, ordinal),
      ordinal,
      bytes: 100,
      persistedAt: '2026-12-20T02:59:43.573Z',
    }));
    h.activities.manifest.mockImplementation(async () => [...sources]);
    h.activities.listNeighbors.mockImplementation(
      (async () => sources) as never,
    );
    h.activities.readPage.mockImplementation((async (id: string) => ({
      text: `quota ${stored[sources.findIndex((source) => source.id === id)]}`,
      scannedBytes: 100,
      truncated: false,
    })) as never);
    h.deps.getHistory = () => window;
    h.source.getHistory = () => window;
    await call(tools(extension?.(h) ?? h.extension), 'recallFromMemory', {
      question: 'When was the quota raised?',
    });
    const run = async (name: string, input: unknown) => {
      const text = String(await call(tools(h.reader()), name, input));
      return stored.filter((id, ordinal) =>
        text.includes(sourceId(id, ordinal)),
      );
    };
    return { h, run, search: () => run('searchHistory', search) };
  }
  const search = { query: 'quota', offset: 0 };
  const question = message('question', 'user', 'data-context');
  const reply = message('reply', 'assistant', 'step-start', 'text');
  const step = message('step', 'assistant', 'text', 'tool-runInSandbox');

  it('returns the stored answer without the question', async () => {
    const { search } = await ask(['reply', 'question'], [reply, question]);
    expect(await search()).toEqual(['reply']);
  });

  it('reports no match when only the question contains the words', async () => {
    const { h } = await ask(['question'], [question]);
    expect(await call(tools(h.reader()), 'searchHistory', search)).toContain(
      'No match in scanned evidence.',
    );
  });

  it.each([
    ['a notification', message('later', 'user', 'data-context')],
    ['a todo reminder', message('later', 'user', 'text')],
    ['the time', message('later', 'user', 'data-time')],
    ['a file', message('later', 'user', 'file')],
  ])('leaves out the question when %s follows it', async (_, later) => {
    const { search } = await ask(
      ['reply', 'question', 'later'],
      [reply, question, later],
    );
    expect(await search()).toEqual(['reply']);
  });

  it('leaves out the question when input arrives between tool steps', async () => {
    const { search } = await ask(
      ['reply', 'question', 'step', 'later'],
      [reply, question, step, message('later', 'user', 'data-context')],
    );
    expect(await search()).toEqual(['reply', 'step']);
  });

  it.each(['tool-runInSandbox', 'dynamic-tool'])(
    'keeps what the bot found with %s since the question',
    async (type) => {
      const { search } = await ask(
        ['question', 'found'],
        [question, message('found', 'assistant', type)],
      );
      expect(await search()).toEqual(['found']);
    },
  );

  it('keeps an earlier question that already got its reply', async () => {
    const { search } = await ask(
      ['asked before', 'reply', 'question'],
      [message('asked before', 'user', 'data-context'), reply, question],
    );
    expect(await search()).toEqual(['asked before', 'reply']);
  });

  it.each([
    ['is empty', []],
    ['ends with a finished reply', [question, reply]],
    ['no longer holds the stored messages', [message('new', 'user', 'text')]],
  ])('keeps everything when the live window %s', async (_, window) => {
    const { search } = await ask(['question', 'reply'], window);
    expect(await search()).toEqual(['question', 'reply']);
  });

  it.each(['data-continue', 'data-check'])(
    'leaves out the question while %s keeps its reply going',
    async (type) => {
      const partial = message('partial', 'assistant', 'text');
      const { search } = await ask(
        ['reply', 'question', 'partial', 'signal', 'step'],
        [reply, question, partial, message('signal', 'user', type), step],
      );
      expect(await search()).toEqual(['reply', 'partial', 'step']);
    },
  );

  it('keeps the question once its continued reply is finished', async () => {
    const { search } = await ask(
      ['question', 'partial', 'reply', 'next'],
      [
        question,
        message('partial', 'assistant', 'text'),
        message('signal', 'user', 'data-continue'),
        reply,
        message('next', 'user', 'text'),
      ],
    );
    expect(await search()).toEqual(['question', 'partial', 'reply']);
  });

  it('keeps main-session input when a consult session asks', async () => {
    const { search } = await ask(['question'], [question], (h) =>
      h.recall.extension.create(
        makeDeps({
          getHistory: () => [message('consult question', 'user', 'text')],
          createChildSession: h.deps.createChildSession,
        }),
      ),
    );
    expect(await search()).toEqual(['question']);
  });

  it('leaves the question out of every history listing', async () => {
    const { run } = await ask(['old', 'reply', 'question'], [reply, question]);
    expect(await run('listHistory', { offset: 0 })).toEqual(['old', 'reply']);
    expect(await run('listRecentHistory', { count: 2 })).toEqual([
      'old',
      'reply',
    ]);
    expect(
      await run('listHistoryNeighbors', { id: sourceId('reply', 1), count: 1 }),
    ).toEqual(['old', 'reply']);
  });

  it('lists the full count of recent history behind a long unanswered burst', async () => {
    const waiting = Array.from({ length: 250 }, (_, i) =>
      message(`waiting ${i}`, 'user', 'data-context'),
    );
    const { run } = await ask(
      ['old', 'reply', ...waiting.map(({ id }) => id)],
      [reply, ...waiting],
    );
    expect(await run('listRecentHistory', { count: 2 })).toEqual([
      'old',
      'reply',
    ]);
  });

  it('still reads the question by its exact id', async () => {
    const { h } = await ask(['question'], [question]);
    expect(
      await call(tools(h.reader()), 'readHistory', {
        id: sourceId('question', 0),
        offset: 0,
      }),
    ).toContain('quota question');
  });

  it('keeps page offsets stable while the main session moves on', async () => {
    const stored = Array.from({ length: 150 }, (_, i) => `old ${i}`);
    const window = [reply, question];
    const { h, run } = await ask([...stored, 'question'], window);
    const first = await call(tools(h.reader()), 'searchHistory', {
      query: 'absent',
      offset: 0,
    });
    expect(first).toContain('"offset":100');
    window.push(reply);
    expect(
      await run('searchHistory', { query: 'quota old 49', offset: 100 }),
    ).toEqual(['old 49']);
    expect(await run('searchHistory', search)).not.toContain('question');
  });
});
