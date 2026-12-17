import { randomUUID } from 'node:crypto';

import type { ExtendedUIMessage } from '@/session/chat/message-types';

import { REALTIME_SOURCE_ENV } from './commit-messages';
import type { RealtimeCommitEvent } from './types';

/** One spoken utterance or fragment, as recorded from a realtime call. */
export interface RealtimeTranscriptLine {
  readonly speaker: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
  readonly interrupted?: boolean;
  /** Continues the previous line verbatim: a delta with its own spacing. */
  readonly delta?: boolean;
  /** Call-relative bounds of an approximate (GPT-Live) transcript group. */
  readonly startMs?: number;
  readonly endMs?: number;
}

type TranscriptEvent = Extract<
  RealtimeCommitEvent,
  {
    type:
      | 'user-transcript'
      | 'assistant-transcript'
      | 'approximate-transcript-group';
  }
>;

export function isTranscriptEvent(
  event: RealtimeCommitEvent,
): event is TranscriptEvent {
  return (
    event.type === 'user-transcript' ||
    event.type === 'assistant-transcript' ||
    event.type === 'approximate-transcript-group'
  );
}

export function toTranscriptLine(
  event: TranscriptEvent,
): RealtimeTranscriptLine {
  if (event.type === 'approximate-transcript-group')
    return {
      speaker: event.speaker,
      text: event.text,
      timestamp: event.timestamp,
      startMs: event.startMs,
      endMs: event.endMs,
    };
  return {
    speaker: event.type === 'user-transcript' ? 'user' : 'assistant',
    text: event.text,
    timestamp: event.timestamp,
    ...(event.interrupted && { interrupted: true }),
    ...(event.delta && { delta: true }),
  };
}

/**
 * A message closes at this size even while main stays idle, so one long call
 * cannot grow a single history row without bound.
 */
export const OPEN_TRANSCRIPT_MAX_CHARACTERS = 16_000;

interface Line {
  speaker: 'user' | 'assistant';
  text: string;
  interrupted: boolean;
}

/**
 * The open transcript message of one call: consecutive transcript lines that
 * main has not stepped over yet. Rendered into one context message object
 * that is edited in place, so every update rewrites the same history row.
 */
export class OpenRealtimeTranscript {
  readonly message: ExtendedUIMessage = {
    id: `realtime-transcript:${randomUUID()}`,
    role: 'user',
    parts: [],
  };
  private readonly lines: Line[] = [];
  private timestamp: string | undefined;
  private startMs: number | undefined;
  private endMs: number | undefined;
  private approximate = false;
  private characters = 0;
  /** Lines changed since the last {@link render}. */
  dirty = false;

  constructor(readonly callId: string) {}

  get full(): boolean {
    return this.characters >= OPEN_TRANSCRIPT_MAX_CHARACTERS;
  }

  /** Adds a line; false when it carries no text. */
  append(line: RealtimeTranscriptLine): boolean {
    const text = line.text.replace(/\s+/g, ' ');
    if (!text.trim()) return false;
    this.dirty = true;
    this.timestamp ??= line.timestamp;
    if (line.startMs !== undefined && line.endMs !== undefined) {
      this.approximate = true;
      this.startMs = Math.min(this.startMs ?? line.startMs, line.startMs);
      this.endMs = Math.max(this.endMs ?? line.endMs, line.endMs);
    }
    const last = this.lines.at(-1);
    const before = last?.text.length ?? 0;
    if (last && last.speaker === line.speaker && !last.interrupted) {
      last.text =
        line.delta || /\s$/.test(last.text) || /^[\s.,!?;:)]/.test(text)
          ? last.text + text
          : `${last.text} ${text}`;
      last.interrupted = line.interrupted === true;
      this.characters += last.text.length - before;
    } else {
      this.lines.push({
        speaker: line.speaker,
        text,
        interrupted: line.interrupted === true,
      });
      this.characters += text.length;
    }
    return true;
  }

  get id(): string {
    return this.message.id;
  }

  /**
   * Writes the current lines into {@link message} in place. A holder whose
   * message is already in a session window must call `markMessageChanged`.
   */
  render(): ExtendedUIMessage {
    this.dirty = false;
    const header = `[Voice call transcript${this.approximate ? ', approximate' : ''}]`;
    const body = this.lines.map(
      (line) =>
        `${line.speaker === 'user' ? 'Caller' : 'You (voice)'}: ${line.text.trim()}${
          line.interrupted ? ' [interrupted]' : ''
        }`,
    );
    this.message.parts = [
      {
        type: 'data-context',
        data: {
          sourceEnv: REALTIME_SOURCE_ENV,
          metadata: {
            kind: 'realtime-transcript',
            timestamp: this.timestamp ?? '',
            ...(this.startMs !== undefined &&
              this.endMs !== undefined && {
                startMs: this.startMs,
                endMs: this.endMs,
              }),
          },
          content: [{ type: 'text', text: [header, ...body].join('\n') }],
        },
      },
    ];
    return this.message;
  }
}
