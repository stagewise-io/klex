import { describe, expect, it } from 'vitest';

import {
  OPEN_TRANSCRIPT_MAX_CHARACTERS,
  OpenRealtimeTranscript,
  toTranscriptLine,
} from './realtime-transcript';

const timestamp = '2026-12-17T10:00:41.250Z';

function text(transcript: OpenRealtimeTranscript): string {
  const part = transcript.render().parts[0];
  if (part?.type !== 'data-context') throw new Error('Expected context');
  const content = part.data.content[0];
  if (content?.type !== 'text') throw new Error('Expected text');
  return content.text;
}

describe('OpenRealtimeTranscript', () => {
  it('renders one context message with one timestamp and a line per turn', () => {
    const transcript = new OpenRealtimeTranscript('call');
    for (const [speaker, spoken] of [
      ['user', 'Can you check my calendar for tomorrow?'],
      ['assistant', 'Sure, one moment.'],
      ['user', 'And move the dentist to Friday.'],
      ['assistant', "Done, it's Friday at ten."],
    ] as const)
      transcript.append({ speaker, text: spoken, timestamp });

    expect(transcript.render()).toEqual({
      id: transcript.id,
      role: 'user',
      parts: [
        {
          type: 'data-context',
          data: {
            sourceEnv: 'realtime-voice',
            metadata: { kind: 'realtime-transcript', timestamp },
            content: [
              {
                type: 'text',
                text: [
                  '[Voice call transcript]',
                  'Caller: Can you check my calendar for tomorrow?',
                  'You (voice): Sure, one moment.',
                  'Caller: And move the dentist to Friday.',
                  "You (voice): Done, it's Friday at ten.",
                ].join('\n'),
              },
            ],
          },
        },
      ],
    });
  });

  it('joins Gemini input deltas of one caller turn into one line', () => {
    const transcript = new OpenRealtimeTranscript('call');
    for (const fragment of ['I', 'want to', 'check my', 'calendar', '?'])
      transcript.append(
        toTranscriptLine({
          type: 'user-transcript',
          eventId: `gemini-user-${fragment}`,
          timestamp,
          text: fragment,
        }),
      );
    transcript.append(
      toTranscriptLine({
        type: 'assistant-transcript',
        eventId: 'gemini-assistant',
        timestamp,
        text: 'Sure, one moment.',
      }),
    );
    for (const fragment of ['What is ', 'the weather', ', too?'])
      transcript.append({ speaker: 'user', text: fragment, timestamp });

    expect(text(transcript)).toBe(
      [
        '[Voice call transcript]',
        'Caller: I want to check my calendar?',
        'You (voice): Sure, one moment.',
        'Caller: What is the weather, too?',
      ].join('\n'),
    );
    expect(transcript.render().parts).toHaveLength(1);
  });

  it('marks interrupted turns and starts a new line after them', () => {
    const transcript = new OpenRealtimeTranscript('call');
    transcript.append({
      speaker: 'assistant',
      text: 'Let me',
      timestamp,
      interrupted: true,
    });
    transcript.append({ speaker: 'assistant', text: 'Yes?', timestamp });

    expect(text(transcript)).toBe(
      '[Voice call transcript]\nYou (voice): Let me [interrupted]\nYou (voice): Yes?',
    );
  });

  it('keeps the GPT-Live span in metadata and drops constant fields', () => {
    const transcript = new OpenRealtimeTranscript('call');
    for (const [speaker, spoken, startMs, endMs] of [
      ['user', 'Hello', 41_250, 43_900],
      ['assistant', 'Hi', 44_000, 45_100],
    ] as const)
      transcript.append(
        toTranscriptLine({
          type: 'approximate-transcript-group',
          eventId: `${startMs}`,
          timestamp,
          speaker,
          text: spoken,
          startMs,
          endMs,
        }),
      );

    const part = transcript.render().parts[0];
    expect(part).toMatchObject({
      data: {
        metadata: {
          kind: 'realtime-transcript',
          timestamp,
          startMs: 41_250,
          endMs: 45_100,
        },
        content: [
          {
            text: '[Voice call transcript, approximate]\nCaller: Hello\nYou (voice): Hi',
          },
        ],
      },
    });
    expect(
      Object.keys((part as { data: { metadata: object } }).data.metadata),
    ).toEqual(['kind', 'timestamp', 'startMs', 'endMs']);
  });

  it('ignores empty lines and tracks unrendered changes', () => {
    const transcript = new OpenRealtimeTranscript('call');
    expect(transcript.append({ speaker: 'user', text: '  ', timestamp })).toBe(
      false,
    );
    expect(transcript.dirty).toBe(false);
    expect(transcript.append({ speaker: 'user', text: 'Hi', timestamp })).toBe(
      true,
    );
    expect(transcript.dirty).toBe(true);
    const message = transcript.render();
    expect(transcript.dirty).toBe(false);
    transcript.append({ speaker: 'assistant', text: 'Hello', timestamp });
    expect(transcript.render()).toBe(message);
  });

  it('reports full at the size bound', () => {
    const transcript = new OpenRealtimeTranscript('call');
    transcript.append({
      speaker: 'user',
      text: 'x'.repeat(OPEN_TRANSCRIPT_MAX_CHARACTERS - 1),
      timestamp,
    });
    expect(transcript.full).toBe(false);
    transcript.append({ speaker: 'user', text: 'y', timestamp });
    expect(transcript.full).toBe(true);
  });
});
