import { describe, expect, it } from 'vitest';

import { parseGeminiLiveServerEvents } from './wire-events';

describe('parseGeminiLiveServerEvents', () => {
  it('ignores thought text while preserving audio and public transcripts', () => {
    const audio = Buffer.alloc(960).toString('base64');
    const events = parseGeminiLiveServerEvents(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: 'Hey everyone!' },
          modelTurn: {
            parts: [
              { thought: true, text: 'Hmm. I should say a quick hello.' },
              {
                thought: true,
                text: 'Internal thinking with audio.',
                inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio },
              },
              { text: 'Welcome!' },
              { thought: false, text: 'How are you?' },
            ],
          },
          turnComplete: true,
        },
      }),
    );

    expect(events).toEqual([
      { type: 'output-transcript', transcript: 'Hey everyone!' },
      { type: 'model-thought' },
      { type: 'model-thought' },
      { type: 'output-audio-delta', delta: audio },
      { type: 'output-transcript', transcript: 'Welcome!' },
      { type: 'output-transcript', transcript: 'How are you?' },
      { type: 'turn-complete' },
    ]);
  });

  it('tracks model activity without a transcript for a thought-only message', () => {
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [{ thought: true, text: 'I should say a quick hello.' }],
            },
          },
        }),
      ),
    ).toEqual([{ type: 'model-thought' }]);
  });

  it('reports background reasoning status before turn completion', () => {
    for (const [interactionStatus, inProgress] of [
      ['IN_PROGRESS', true],
      ['IDLE', false],
    ] as const)
      expect(
        parseGeminiLiveServerEvents(
          JSON.stringify({
            serverContent: { turnComplete: true, interactionStatus },
          }),
        ),
      ).toEqual([
        { type: 'interaction-status', inProgress },
        { type: 'turn-complete' },
      ]);
    expect(
      parseGeminiLiveServerEvents(
        JSON.stringify({
          serverContent: { turnComplete: true, interactionStatus: 'OTHER' },
        }),
      ),
    ).toEqual([{ type: 'turn-complete' }]);
  });
});
