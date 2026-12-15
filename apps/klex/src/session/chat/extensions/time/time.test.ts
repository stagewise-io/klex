import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDataPartDispatcher } from '@/session/chat/utils/history-view';

import { CHECKPOINT_DATA_PART_TRANSFORMERS } from '../../checkpoint';
import type { ExtendedUIMessage } from '../../message-types';
import { convertToModelMessagesExtended } from '../../utils/convert-to-model-messages';
import {
  createDataPart,
  type ExtensionDeps,
  type ProvisionalStepContext,
} from '../extension-api';
import { createTimeExt, type TimeExtConfig, timeHistoryBlocks } from './time';

it.each([Number.MAX_VALUE, 8_640_000_000_001, -8_640_000_000_001])(
  'omits out-of-range Unix timestamp %s from history',
  (timestamp) => {
    expect(timeHistoryBlocks({ timestamp, tz: 'UTC' })).toEqual([]);
  },
);

vi.mock('./system-prompt.md', () => ({
  default: 'time prompt',
}));

const TIME_KEY = 'time';
const TIMEZONE_KEY = 'timezone';

/** Extracts and asserts a data part transformer from an extension. */
function getTransformer(
  ext: ReturnType<ReturnType<typeof createTimeExt>['create']>,
  key: string,
) {
  const transformer = ext.dataPartTransformers?.[key];
  if (!transformer) throw new Error(`${key} transformer not registered`);
  return (data: unknown, occurrence = 0) =>
    createDataPartDispatcher({ [key]: transformer }).materialize(
      key,
      data,
      occurrence,
    );
}

// --- Fixed timestamps (UTC) ---
// Sunday, 12.4.2026, 15:30 UTC
const TS_SUN_1530 = 1_776_007_800;
// Sunday, 12.4.2026, 16:45 UTC
const TS_SUN_1645 = 1_776_012_300;
// Monday, 13.4.2026, 9:00 UTC
const TS_MON_0900 = 1_776_070_800;

const DEFAULT_CONFIG: TimeExtConfig = {
  timeUpdatePeriod: 300,
  timezone: 'UTC',
};

// --- helpers ---

function makeTimeMessage(timestamp: number, tz = 'UTC'): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'user',
    parts: [{ type: 'data-time', data: { timestamp, tz } }],
  } as unknown as ExtendedUIMessage;
}

function makeTimeAndTimezoneMessage(
  timestamp: number,
  tz = 'UTC',
): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'user',
    parts: [
      { type: 'data-time', data: { timestamp, tz } },
      { type: 'data-timezone', data: { tz, timestamp } },
    ],
  } as unknown as ExtendedUIMessage;
}

function makeTextMessage(text: string): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'assistant',
    parts: [{ type: 'text', text }],
  } as unknown as ExtendedUIMessage;
}

function makeSummaryMessage(summary: string): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'user',
    parts: [createDataPart('context-summary', { summary }) as never],
  };
}

function makeUserMessage(text: string): ExtendedUIMessage {
  return {
    id: randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  } as unknown as ExtendedUIMessage;
}

function makeDeps(
  overrides?: Partial<ExtensionDeps> & {
    getDataDir?: () => string;
  },
): ExtensionDeps {
  const dataDirectory =
    overrides?.getDataDir?.() ?? '/tmp/test-time-extension-data';
  return {
    getHistory: vi.fn(() => []),
    insertMessageAfter: vi.fn(() => true),
    checkpoints: { commit: vi.fn(() => ({ status: 'pending' as const })) },
    inbox: {
      send: vi.fn(),
      sendMessage: vi.fn(),
      close: vi.fn(),
    },
    config: {} as ExtensionDeps['config'],
    modelResolver: {} as ExtensionDeps['modelResolver'],
    generateText: vi.fn(),
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
    } as unknown as ExtensionDeps['logger'],
    logging: {
      child: () => ({ info: vi.fn() }) as unknown as ExtensionDeps['logger'],
    } as unknown as ExtensionDeps['logging'],
    mcp: {} as unknown as ExtensionDeps['mcp'],
    sessionId: 'test-session',
    ...overrides,
    getDataDir: vi.fn(() => dataDirectory),
  } as ExtensionDeps;
}

beforeEach(() => {
  vi.clearAllMocks();
});

// --- tests ---

describe('createTimeExt', () => {
  it('returns a factory with correct identifier and displayName', () => {
    const factory = createTimeExt(DEFAULT_CONFIG);
    expect(factory.identifier).toBe('io.stagewise/time');
    expect(factory.displayName).toBe('Time');
  });

  it.each([NaN, Infinity, -Infinity, -1, 1.5])(
    'rejects invalid update period %s',
    (timeUpdatePeriod) => {
      expect(() =>
        createTimeExt({ timeUpdatePeriod, timezone: 'UTC' }),
      ).toThrow('timeUpdatePeriod must be a non-negative integer');
    },
  );

  it('rejects an invalid configured timezone', () => {
    expect(() =>
      createTimeExt({ timeUpdatePeriod: 300, timezone: 'Fake/Zone' }),
    ).toThrow('timezone must be a valid IANA identifier');
  });

  it('captures one timezone for every instance created by the factory', () => {
    const config = { timeUpdatePeriod: 300, timezone: 'Europe/Berlin' };
    const factory = createTimeExt(config);
    config.timezone = 'Asia/Tokyo';

    expect(factory.create(makeDeps()).introspect?.()).toMatchObject({
      timezone: 'Europe/Berlin',
    });
  });
});

describe('TimeExt tools', () => {
  it('does not expose timezone updates in standard sessions', () => {
    const tools = createTimeExt(DEFAULT_CONFIG)
      .create(makeDeps())
      .getTools?.({} as never);

    expect(tools).not.toHaveProperty('updateTimezone');
  });
});

describe('TimeExt.getProvisionalStepContext', () => {
  it('returns time and timezone when no time part exists', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [makeUserMessage('hello')],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual([
      'data-time',
      'data-timezone',
    ]);
  });

  it('returns both parts when timezone is missing but time is recent', () => {
    const recentTs = Math.floor(Date.now() / 1000) - 10;
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [makeTimeMessage(recentTs)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual([
      'data-time',
      'data-timezone',
    ]);
  });

  it('returns only time when timezone exists and time is stale', () => {
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [makeTimeAndTimezoneMessage(oldTs)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual(['data-time']);
  });

  it('returns no parts when time is recent and timezone exists', () => {
    const recentTs = Math.floor(Date.now() / 1000) - 10;
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [makeTimeAndTimezoneMessage(recentTs)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result).toEqual({ parts: [] });
  });

  it('uses the latest time part when multiple exist', () => {
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const recentTs = Math.floor(Date.now() / 1000) - 10;
    const history = [
      makeTimeAndTimezoneMessage(oldTs),
      makeTextMessage('hello'),
      makeTimeAndTimezoneMessage(recentTs),
    ];
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      history,
      {} as never,
    ) as ProvisionalStepContext;

    expect(result).toEqual({ parts: [] });
  });

  it('refreshes at the exact update-period boundary', () => {
    const now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const result = ext.getProvisionalStepContext?.(
      [makeTimeAndTimezoneMessage(now - DEFAULT_CONFIG.timeUpdatePeriod)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual(['data-time']);
    clock.mockRestore();
  });

  it('always refreshes when the update period is zero', () => {
    const now = Math.floor(Date.now() / 1000);
    const ext = createTimeExt({ timeUpdatePeriod: 0, timezone: 'UTC' }).create(
      makeDeps(),
    );
    const result = ext.getProvisionalStepContext?.(
      [makeTimeAndTimezoneMessage(now)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual(['data-time']);
  });

  it('ignores structurally malformed historical context', () => {
    const history = [
      {
        id: randomUUID(),
        role: 'user',
        parts: [
          { type: 'data-time', data: null },
          { type: 'data-timezone', data: { tz: 'UTC' } },
        ],
      } as unknown as ExtendedUIMessage,
    ];
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    expect(() =>
      ext.getProvisionalStepContext?.(history, {} as never),
    ).not.toThrow();
    const result = ext.getProvisionalStepContext?.(
      history,
      {} as never,
    ) as ProvisionalStepContext;
    expect(result.parts.map((part) => part.type)).toEqual([
      'data-time',
      'data-timezone',
    ]);
  });

  it('returns time and timezone when the startup timezone differs from history', () => {
    const recentTs = Math.floor(Date.now() / 1000) - 10;
    const history = [makeTimeAndTimezoneMessage(recentTs, 'UTC')];
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'Europe/Berlin',
    }).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      history,
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual([
      'data-time',
      'data-timezone',
    ]);
    const tzData = (result.parts[1] as { type: string; data: { tz: string } })
      .data;
    expect(tzData.tz).toBe('Europe/Berlin');
  });

  it('returns initial time and timezone for empty history', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual([
      'data-time',
      'data-timezone',
    ]);
  });

  it('does not mutate history or use direct persistence dependencies', () => {
    const history = [makeUserMessage('hello')];
    const deps = makeDeps();
    const ext = createTimeExt(DEFAULT_CONFIG).create(deps);
    ext.getProvisionalStepContext?.(history, {} as never);

    expect(history).toHaveLength(1);
    expect(deps.insertMessageAfter).not.toHaveBeenCalled();
    expect(deps.inbox.sendMessage).not.toHaveBeenCalled();
  });

  it('refreshes a timestamp from the future after clock rollback', () => {
    const futureTs = Math.floor(Date.now() / 1000) + 60;
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const result = ext.getProvisionalStepContext?.(
      [makeTimeAndTimezoneMessage(futureTs)],
      {} as never,
    ) as ProvisionalStepContext;

    expect(result.parts.map((part) => part.type)).toEqual(['data-time']);
  });
});

describe('TimeExt.getCheckpointCarry', () => {
  /** Builds the header core would write: summary first, then carry parts. */
  function makeHeader(
    carry: ExtendedUIMessage['parts'],
    summary = 'Earlier history',
  ): ExtendedUIMessage {
    const header = makeSummaryMessage(summary);
    return { ...header, parts: [...header.parts, ...carry] };
  }

  it('no longer transforms history itself', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    expect(ext.historyTransformer).toBeUndefined();
  });

  it('carries the latest time and timezone from the dropped prefix', async () => {
    const earlier = makeTimeAndTimezoneMessage(TS_SUN_1530, 'UTC');
    const latest = makeTimeAndTimezoneMessage(TS_SUN_1645, 'Europe/Berlin');
    const dropped = [earlier, makeTextMessage('answer'), latest];
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.(dropped);

    expect(carry).toEqual([latest.parts[0], latest.parts[1]]);
    // Returned parts are clones, not references into the dropped messages.
    expect(carry?.[0]).not.toBe(latest.parts[0]);

    const modelMessages = await convertToModelMessagesExtended(
      [makeHeader(carry ?? [])],
      { ...CHECKPOINT_DATA_PART_TRANSFORMERS, ...ext.dataPartTransformers },
    );
    expect(modelMessages[0]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: '# summary\ncontent: |\n~ Earlier history\n\n' },
        { type: 'text', text: '# time Sunday, 12.4.2026, 18:45\n\n' },
        {
          type: 'text',
          text: '# timezone Europe/Berlin, CEST, +02:00\n\n',
        },
      ],
    });
  });

  it('carries state that only lives in a previous checkpoint header', async () => {
    const latest = makeTimeAndTimezoneMessage(TS_SUN_1645, 'Europe/Berlin');
    const previousHeader = makeHeader(latest.parts);
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.([
      previousHeader,
      makeUserMessage('one'),
      makeTextMessage('answer'),
    ]);

    expect(carry).toEqual(latest.parts);
  });

  it('omits synthetic time and uses the startup timezone when none existed', async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'Asia/Tokyo',
    }).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.([makeTextMessage('before')]);

    expect(carry).toEqual([
      { type: 'data-timezone', data: { tz: 'Asia/Tokyo', timestamp: now } },
    ]);
    clock.mockRestore();
  });

  it('carries time independently and falls back for a missing timezone', async () => {
    const now = 1_800_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const time = makeTimeMessage(TS_SUN_1530, 'Europe/Berlin');
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.([time]);

    expect(carry).toEqual([
      time.parts[0],
      { type: 'data-timezone', data: { tz: 'UTC', timestamp: now } },
    ]);
    clock.mockRestore();
  });

  it('carries timezone independently without inventing a missing time', async () => {
    const timezone = {
      id: randomUUID(),
      role: 'user',
      parts: [
        createDataPart(TIMEZONE_KEY, {
          tz: 'Europe/Berlin',
          timestamp: TS_SUN_1530,
        }) as never,
      ],
    } as ExtendedUIMessage;
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.([timezone]);

    expect(carry).toEqual([timezone.parts[0]]);
  });

  it('ignores malformed context and carries the latest valid parts', async () => {
    const valid = makeTimeAndTimezoneMessage(TS_SUN_1530, 'UTC');
    const malformed = {
      id: randomUUID(),
      role: 'user',
      parts: [
        { type: 'data-time', data: { timestamp: Number.NaN } },
        {
          type: 'data-timezone',
          data: { tz: 'Invalid/Zone', timestamp: TS_SUN_1645 },
        },
      ],
    } as unknown as ExtendedUIMessage;
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = await ext.getCheckpointCarry?.([valid, malformed]);

    expect(carry).toEqual(valid.parts);
  });

  it('carried parts suppress redundant provisional re-emission', async () => {
    const now = TS_MON_0900;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const recent = makeTimeAndTimezoneMessage(now - 10, 'UTC');
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());

    const carry = (await ext.getCheckpointCarry?.([recent])) ?? [];
    const window = [makeHeader(carry), makeUserMessage('next')];
    const result = ext.getProvisionalStepContext?.(
      window,
      {} as never,
    ) as ProvisionalStepContext;

    expect(result).toEqual({ parts: [] });
    clock.mockRestore();
  });
});

describe('TimeExt.getTools — getTime', () => {
  it('returns formatted time in persisted timezone (UTC) without injecting', async () => {
    const deps = makeDeps();
    const ext = createTimeExt(DEFAULT_CONFIG).create(deps);
    const tools = ext.getTools?.({} as never) ?? {};
    expect(tools.getTime).toBeDefined();

    const result = await tools.getTime?.execute?.(
      {} as never,
      { toolCallId: 'test', messages: [] } as never,
    );
    expect(typeof result?.time).toBe('string');
    expect(result?.time).toMatch(/\+00:00$/);
    expect(deps.inbox.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['whitespace', '   '],
  ])('treats timezone=%s as no override', async (_label, timezone) => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const tools = ext.getTools?.({} as never) ?? {};
    const schema = tools.getTime?.inputSchema as {
      safeParse: (input: unknown) => { success: boolean };
    };

    expect(schema.safeParse({ timezone }).success).toBe(true);
    const result = await tools.getTime?.execute?.(
      { timezone } as never,
      { toolCallId: 'test', messages: [] } as never,
    );

    expect(result?.time).toMatch(/\+00:00$/);
  });

  it('returns time in a specified timezone without changing the startup timezone', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(TS_SUN_1530 * 1000);
    const deps = makeDeps();
    const ext = createTimeExt(DEFAULT_CONFIG).create(deps);
    const tools = ext.getTools?.({} as never) ?? {};

    const result = await tools.getTime?.execute?.(
      { timezone: 'Europe/Berlin' } as never,
      { toolCallId: 'test', messages: [] } as never,
    );
    // Berlin in April is CEST → +02:00
    expect(result?.time).toMatch(/\+02:00$/);
    // The process-wide startup timezone remains unchanged.
    expect(ext.introspect?.()).toMatchObject({ timezone: 'UTC' });
    expect(deps.inbox.sendMessage).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it('rejects invalid timezone with a compact error', async () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const tools = ext.getTools?.({} as never) ?? {};

    await expect(
      tools.getTime?.execute?.(
        { timezone: 'Fake/Zone' } as never,
        { toolCallId: 'test', messages: [] } as never,
      ),
    ).rejects.toThrow(/Invalid timezone "Fake\/Zone".*IANA/);
  });
});

describe('TimeExt.dataPartTransformers — time (UTC)', () => {
  it('renders legacy parts without timezone in UTC', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);
    expect(transformer({ timestamp: TS_SUN_1530 }, 0)).toEqual([
      { type: 'text', text: '# time Sunday, 12.4.2026, 15:30\n\n' },
    ]);
  });

  it.each([null, {}, { timestamp: Number.NaN, tz: 'UTC' }])(
    'drops malformed timestamp data %# instead of breaking conversion',
    (data) => {
      const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
      const transformer = getTransformer(ext, TIME_KEY);
      expect(transformer(data, 0)).toEqual([]);
    },
  );

  it('renders full format for the first occurrence (occurrence 0)', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);
    const result = transformer({ timestamp: TS_SUN_1530, tz: 'UTC' }, 0);
    expect(result).toEqual([
      { type: 'text', text: '# time Sunday, 12.4.2026, 15:30\n\n' },
    ]);
  });

  it('renders short format for subsequent occurrence on the same day', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);

    transformer({ timestamp: TS_SUN_1530, tz: 'UTC' }, 0);
    const result = transformer({ timestamp: TS_SUN_1645, tz: 'UTC' }, 1);
    expect(result).toEqual([{ type: 'text', text: '# time 16:45\n\n' }]);
  });

  it('renders full format when the calendar day changes', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);

    transformer({ timestamp: TS_SUN_1530, tz: 'UTC' }, 0);
    const result = transformer({ timestamp: TS_MON_0900, tz: 'UTC' }, 1);
    expect(result).toEqual([
      { type: 'text', text: '# time Monday, 13.4.2026, 9:00\n\n' },
    ]);
  });

  it('renders full format on occurrence 0 even if day matches previous pass', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);

    transformer({ timestamp: TS_SUN_1530, tz: 'UTC' }, 0);
    transformer({ timestamp: TS_SUN_1645, tz: 'UTC' }, 1);

    // New pass — occurrence 0, same day — should still be full
    const result = transformer({ timestamp: TS_SUN_1645, tz: 'UTC' }, 0);
    expect(result[0]).toEqual({
      type: 'text',
      text: '# time Sunday, 12.4.2026, 16:45\n\n',
    });
  });
});

describe('TimeExt.dataPartTransformers — time (Europe/Berlin)', () => {
  // April 12, 2026 is during CEST (UTC+2)
  it('renders in the stored timezone, not the current extension timezone', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);
    // 15:30 UTC → 17:30 CEST
    const result = transformer(
      { timestamp: TS_SUN_1530, tz: 'Europe/Berlin' },
      0,
    );
    expect(result).toEqual([
      { type: 'text', text: '# time Sunday, 12.4.2026, 17:30\n\n' },
    ]);
  });

  it('short format also uses the stored timezone', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIME_KEY);
    transformer({ timestamp: TS_SUN_1530, tz: 'Europe/Berlin' }, 0);
    // 16:45 UTC → 18:45 CEST
    const result = transformer(
      { timestamp: TS_SUN_1645, tz: 'Europe/Berlin' },
      1,
    );
    expect(result).toEqual([{ type: 'text', text: '# time 18:45\n\n' }]);
  });

  it('renders historical context using its recorded timezone', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const timeTransformer = getTransformer(ext, TIME_KEY);
    const timezoneTransformer = getTransformer(ext, TIMEZONE_KEY);

    expect({
      time: timeTransformer({ timestamp: TS_SUN_1530, tz: 'Europe/Berlin' }, 0),
      timezone: timezoneTransformer(
        { tz: 'Europe/Berlin', timestamp: TS_SUN_1530 },
        0,
      ),
    }).toEqual({
      time: [{ type: 'text', text: '# time Sunday, 12.4.2026, 17:30\n\n' }],
      timezone: [
        {
          type: 'text',
          text: '# timezone Europe/Berlin, CEST, +02:00\n\n',
        },
      ],
    });
  });
});

describe('TimeExt.dataPartTransformers — timezone', () => {
  it('always renders VV, z, XXX format (UTC)', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIMEZONE_KEY);
    const result = transformer({ tz: 'UTC', timestamp: TS_SUN_1530 }, 0);
    expect(result).toEqual([
      { type: 'text', text: '# timezone UTC, UTC, +00:00\n\n' },
    ]);
  });

  it('renders VV, z, XXX for Europe/Berlin', () => {
    const ext = createTimeExt(DEFAULT_CONFIG).create(makeDeps());
    const transformer = getTransformer(ext, TIMEZONE_KEY);
    const result = transformer(
      { tz: 'Europe/Berlin', timestamp: TS_SUN_1530 },
      0,
    );
    expect(result).toEqual([
      {
        type: 'text',
        text: '# timezone Europe/Berlin, CEST, +02:00\n\n',
      },
    ]);
  });
});

describe('TimeExt.dataPartTransformers — timezone abbreviation', () => {
  // 15.12.2026, 12:00 UTC: northern winter, southern summer
  const TS_DEC = 1_797_336_000;
  // 15.7.2026, 12:00 UTC: northern summer, southern winter
  const TS_JUL = 1_784_116_800;

  const transformer = getTransformer(
    createTimeExt(DEFAULT_CONFIG).create(makeDeps()),
    TIMEZONE_KEY,
  );

  function zoneLine(tz: string, timestamp: number) {
    const result = transformer({ tz, timestamp }, 0);
    const text = (result[0] as { text?: string } | undefined)?.text ?? '';
    const prefix = `# timezone ${tz}, `;
    if (!text.startsWith(prefix)) throw new Error(`no timezone line: ${text}`);
    const [label = '', offset = ''] = text
      .slice(prefix.length)
      .trimEnd()
      .split(', ');
    return { label, offset };
  }

  const isGmtStyle = (label: string) => /^(GMT|UTC)([+-]|$)/.test(label);

  it.each([
    ['Europe/Berlin', TS_DEC, 'CET, +01:00'],
    ['Europe/Berlin', TS_JUL, 'CEST, +02:00'],
    ['Europe/Paris', TS_DEC, 'CET, +01:00'],
    ['Europe/Athens', TS_DEC, 'EET, +02:00'],
    ['Europe/Athens', TS_JUL, 'EEST, +03:00'],
    ['Africa/Cairo', TS_DEC, 'EET, +02:00'],
    ['Europe/Lisbon', TS_DEC, 'WET, +00:00'],
    ['Europe/Lisbon', TS_JUL, 'WEST, +01:00'],
    ['Europe/London', TS_DEC, 'GMT, +00:00'],
    ['Europe/London', TS_JUL, 'BST, +01:00'],
    ['Europe/Dublin', TS_JUL, 'IST, +01:00'],
    ['Africa/Johannesburg', TS_DEC, 'SAST, +02:00'],
    ['Africa/Nairobi', TS_DEC, 'EAT, +03:00'],
    ['Asia/Kolkata', TS_DEC, 'IST, +05:30'],
    ['Asia/Jakarta', TS_DEC, 'WIB, +07:00'],
    ['Asia/Hong_Kong', TS_DEC, 'HKT, +08:00'],
    ['Australia/Sydney', TS_DEC, 'AEDT, +11:00'],
    ['Australia/Sydney', TS_JUL, 'AEST, +10:00'],
    ['Pacific/Auckland', TS_DEC, 'NZDT, +13:00'],
    ['America/St_Johns', TS_DEC, 'NST, -03:30'],
    ['America/New_York', TS_DEC, 'EST, -05:00'],
    ['America/New_York', TS_JUL, 'EDT, -04:00'],
    ['America/Los_Angeles', TS_DEC, 'PST, -08:00'],
  ])('labels %s at %i with its real abbreviation (%s)', (tz, ts, expected) => {
    expect(transformer({ tz, timestamp: ts }, 0)).toEqual([
      { type: 'text', text: `# timezone ${tz}, ${expected}\n\n` },
    ]);
  });

  it.each([
    ['Asia/Karachi', 'GMT+5, +05:00'],
    ['Europe/Moscow', 'GMT+3, +03:00'],
    ['Europe/Istanbul', 'GMT+3, +03:00'],
    ['Asia/Tehran', 'GMT+3:30, +03:30'],
    ['America/Sao_Paulo', 'GMT-3, -03:00'],
    ['America/Bogota', 'GMT-5, -05:00'],
    ['Asia/Kathmandu', 'GMT+5:45, +05:45'],
  ])(
    'falls back to the GMT offset for %s instead of inventing a name',
    (tz, expected) => {
      expect(transformer({ tz, timestamp: TS_DEC }, 0)).toEqual([
        { type: 'text', text: `# timezone ${tz}, ${expected}\n\n` },
      ]);
    },
  );

  it.each([
    // POSIX names flip the sign: Etc/GMT+5 is five hours behind UTC
    ['Etc/GMT+5', TS_DEC, 'GMT-5, -05:00'],
    ['Etc/UTC', TS_DEC, 'UTC, +00:00'],
    // legacy aliases and lowercase names are echoed as given
    ['Asia/Calcutta', TS_DEC, 'IST, +05:30'],
    ['US/Eastern', TS_DEC, 'EST, -05:00'],
    ['europe/berlin', TS_DEC, 'CET, +01:00'],
    // the second before and the second of each clock change
    ['Europe/Berlin', 1_774_745_999, 'CET, +01:00'],
    ['Europe/Berlin', 1_774_746_000, 'CEST, +02:00'],
    ['Europe/Berlin', 1_792_889_999, 'CEST, +02:00'],
    ['Europe/Berlin', 1_792_890_000, 'CET, +01:00'],
    // Unix epoch, and 1890 when Berlin still used local mean time
    ['Europe/Berlin', 0, 'CET, +01:00'],
    ['Europe/Berlin', -2_524_521_600, 'GMT+0:53:28, +00:53:28'],
    // quarter-hour, half-hour and two-hour daylight saving
    ['Pacific/Chatham', TS_DEC, 'CHADT, +13:45'],
    ['Australia/Lord_Howe', TS_DEC, 'LHDT, +11:00'],
    ['Australia/Lord_Howe', TS_JUL, 'LHST, +10:30'],
    ['Antarctica/Troll', TS_JUL, 'GMT+2, +02:00'],
    // mixed-case abbreviation
    ['Pacific/Guam', TS_DEC, 'ChST, +10:00'],
  ])('handles odd input %s at %i (%s)', (tz, ts, expected) => {
    expect(transformer({ tz, timestamp: ts }, 0)).toEqual([
      { type: 'text', text: `# timezone ${tz}, ${expected}\n\n` },
    ]);
  });

  it('renders nothing for an unknown zone instead of throwing', () => {
    expect(transformer({ tz: 'Mars/Base', timestamp: TS_DEC }, 0)).toEqual([]);
  });

  const zones = Intl.supportedValuesOf('timeZone');
  // Each check formats every zone; the first one also builds the formatters.
  const ALL_ZONES_TIMEOUT = 30_000;

  it(
    'changes the label of every zone whose clock changes between seasons',
    () => {
      const unchanged = zones.filter((tz) => {
        const dec = zoneLine(tz, TS_DEC);
        const jul = zoneLine(tz, TS_JUL);
        return dec.offset !== jul.offset && dec.label === jul.label;
      });
      expect(unchanged).toEqual([]);
    },
    ALL_ZONES_TIMEOUT,
  );

  it(
    'uses each abbreviation for a single offset on a given day',
    () => {
      // Irish Standard Time (+01:00) and India Standard Time (+05:30) really share IST
      const sharedInRealLife = new Set(['IST']);
      for (const ts of [TS_DEC, TS_JUL]) {
        const offsets = new Map<string, Set<string>>();
        for (const tz of zones) {
          const { label, offset } = zoneLine(tz, ts);
          if (isGmtStyle(label) || sharedInRealLife.has(label)) continue;
          offsets.set(label, (offsets.get(label) ?? new Set()).add(offset));
        }
        const ambiguous = [...offsets].filter(([, set]) => set.size > 1);
        expect(ambiguous).toEqual([]);
      }
    },
    ALL_ZONES_TIMEOUT,
  );

  it(
    'writes GMT-style labels that agree with the offset',
    () => {
      for (const ts of [TS_DEC, TS_JUL]) {
        for (const tz of zones) {
          const { label, offset } = zoneLine(tz, ts);
          if (!isGmtStyle(label)) continue;
          const [, sign = '+', h = '0', m = '00', s] =
            /^(?:GMT|UTC)(?:([+-])(\d{1,2})(?::(\d\d))?(?::(\d\d))?)?$/.exec(
              label,
            ) ?? [];
          const expected = `${sign}${h.padStart(2, '0')}:${m}${s ? `:${s}` : ''}`;
          expect(`${tz} ${offset}`).toBe(`${tz} ${expected}`);
        }
      }
    },
    ALL_ZONES_TIMEOUT,
  );
});

describe('TimeExt.introspect', () => {
  it('returns configuration and default timezone', () => {
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(makeDeps());
    expect(ext.introspect?.()).toEqual({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    });
  });

  it('does not keep mutable timestamp state after producing context', () => {
    const history = [makeUserMessage('hello')];
    const deps = makeDeps({ getHistory: vi.fn(() => history) });
    const ext = createTimeExt({
      timeUpdatePeriod: 300,
      timezone: 'UTC',
    }).create(deps);
    const result = ext.getProvisionalStepContext?.(
      history,
      {} as never,
    ) as ProvisionalStepContext;
    expect(result.parts.length).toBeGreaterThan(0);
    const state = ext.introspect?.() as {
      timeUpdatePeriod: number;
      timezone: string;
    };
    expect(state.timeUpdatePeriod).toBe(300);
    expect(state.timezone).toBe('UTC');
  });
});
