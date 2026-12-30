import { describe, expect, it, vi } from 'vitest';

import type { ExtendedUIMessage } from '@/session/chat/message-types';
import { renderFittedMessage } from '@/session/chat/utils/history-view';

import { writerDetailView, writerView } from './view';

vi.mock('@/session/chat/extensions/time/system-prompt.md', () => ({
  default: 'Time.',
}));

const tool = (toolName: string, input: unknown, output: unknown) =>
  ({
    type: 'dynamic-tool',
    toolCallId: `${toolName}-call`,
    toolName,
    input,
    output,
    state: 'output-available',
  }) as never;

const render = (parts: ExtendedUIMessage['parts']) =>
  writerView([{ id: 'm', role: 'assistant', parts }]).messages.map(
    (message) => renderFittedMessage(message).text,
  );

describe('memory writer view', () => {
  it('keeps multiline sender metadata and message text within the rendered budget', () => {
    const lines = 'x\n'.repeat(800);
    const [preview] = render([
      {
        type: 'data-context',
        data: {
          sourceEnv: 'telegram',
          metadata: {
            origin: 'push-notifications',
            data: { senderId: '42', notes: lines },
          },
          content: [{ type: 'text', text: `Start\n${lines}Reply in German` }],
        },
      },
    ]);
    expect(preview).toContain('data.senderId: 42');
    expect(preview).toContain('Reply in German');
    expect(preview!.length).toBeLessThanOrEqual(3600);
  });
  it('keeps sender metadata and conditional language preferences in the middle of channel messages', () => {
    const padding = 'x'.repeat(500);
    const preference = 'Antworten auf Deutsch, aber PRs bitte auf Englisch.';
    const text = `${padding} ${preference} ${padding}`;
    const [preview] = render([
      {
        type: 'data-context',
        data: {
          sourceEnv: 'telegram',
          metadata: {
            origin: 'push-notifications',
            data: { before: padding, senderId: '1234', after: padding },
          },
          content: [{ type: 'text', text }],
        },
      },
    ]);
    expect(preview).toContain('data.senderId: 1234');
    expect(preview).toContain(preference);
    expect(preview!.length).toBeLessThan(3_600);
  });
  it('expands long text, nested event metadata and tool evidence without exposing secrets or reasoning', () => {
    const evidence = `${'a'.repeat(25_000)}IMPORTANT MIDDLE${'z'.repeat(25_000)}`;
    const messages: ExtendedUIMessage[] = [
      {
        id: 'long',
        role: 'user',
        parts: [
          { type: 'text', text: evidence },
          { type: 'reasoning', text: 'PRIVATE REASONING' },
          {
            type: 'data-context',
            data: {
              sourceEnv: 'slack',
              metadata: {
                origin: 'events',
                data: { nested: { deeper: { evidence } } },
              },
              content: [{ type: 'text', text: evidence }],
            },
          } as never,
          tool(
            'readDocument',
            { evidence },
            {
              text: `${evidence}\u001b[1m ghs_abcdefghijklmnopqrstuvwxyz123456`,
            },
          ),
          tool('learn', {}, 'BOOKKEEPING'),
        ],
      },
    ];
    const compact = writerView(messages)
      .messages.map(renderFittedMessage)
      .map((m) => m.text)
      .join('\n');
    const detail = writerDetailView(messages)
      .messages.map(renderFittedMessage)
      .map((m) => m.text)
      .join('\n');
    expect(compact).not.toContain('IMPORTANT MIDDLE');
    expect(detail.match(/IMPORTANT MIDDLE/g)).toHaveLength(5);
    expect(detail).toContain('[secret]');
    expect(detail).not.toMatch(/ghs_|PRIVATE REASONING|BOOKKEEPING/);
    expect(detail).not.toContain('\u001b');
  });

  // The writer prompt and LINES_FORMAT_PROMPT describe this shape.
  it('renders self records in the line format', () => {
    const [text] = render([
      { type: 'text', text: 'Checking the diff' },
      tool('runCommand', { command: 'git diff' }, 'ok'),
    ]);
    const [output, action] = text?.split('\n\n') ?? [];
    expect(output).toBe('# your_output\ncontent: |\n~ Checking the diff');
    expect(action).toMatch(
      /^# your_action\ntool: runCommand\nstatus: succeeded\ninput: \|\n~ /,
    );
    expect(action).toContain('git diff');
    expect(action).toMatch(/\nresult: \|\n¦ ok$/);
  });

  it('hides internal bookkeeping tools', () => {
    expect(
      render([
        tool('createTodo', { title: 'x' }, 'list'),
        tool('changeTodoReminder', {}, 'list'),
        tool('clearTodo', {}, 'list'),
        tool('learn', { brief: 'unsupported' }, { status: 'queued' }),
        tool('getLearningResult', {}, { report: 'unsupported' }),
      ]),
    ).toEqual([]);
  });

  it('strips terminal codes, unwraps text output and masks tokens', () => {
    const [text] = render([
      tool(
        'runCommand',
        { command: 'git diff' },
        {
          text: '\u001b[?2004l\r\u001b[1mdiff --git a/x b/x\u001b[m\r\ntoken ghs_abcdefghijklmnopqrstuvwxyz123456',
        },
      ),
    ]);
    expect(text).toContain('diff --git a/x b/x');
    expect(text).toContain('token [secret]');
    expect(text).not.toMatch(/\[\?2004l|\[1m|\\u001b|\\r|"text"|ghs_/);
  });

  it('keeps the tail when an unterminated escape sits in the omitted middle', () => {
    const [text] = render([
      tool(
        'runCommand',
        {},
        `HEAD${'a'.repeat(9_000)}\u001b]${'b'.repeat(30_000)}TAIL`,
      ),
    ]);
    expect(text).toContain('HEAD');
    expect(text).toContain('TAIL');
  });

  it('bounds tool input and output', () => {
    const [text] = render([
      tool('runCommand', { code: 'Q'.repeat(3_000) }, 'J'.repeat(3_000)),
    ]);
    expect(text?.match(/Q/g)?.length).toBeLessThan(400);
    expect(text?.match(/J/g)?.length).toBeGreaterThan(500);
    expect(text?.match(/J/g)?.length).toBeLessThan(1_200);
  });
});
