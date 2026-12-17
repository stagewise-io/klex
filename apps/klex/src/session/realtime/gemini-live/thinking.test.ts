import { describe, expect, it } from 'vitest';

import { geminiLiveThinking } from './thinking';

describe('geminiLiveThinking', () => {
  it('requires a level for extended thinking and defaults to LOW', () => {
    expect(
      geminiLiveThinking('gemini-3.8-live-extended-thinking', undefined),
    ).toEqual({ thinkingLevel: 'LOW', backgroundReasoning: true });
    expect(
      geminiLiveThinking('models/gemini-3.8-live-extended-thinking', 'medium'),
    ).toEqual({ thinkingLevel: 'MEDIUM', backgroundReasoning: true });
    expect(
      geminiLiveThinking('GOOGLE/gemini-3.8-live-extended-thinking', undefined),
    ).toEqual({ thinkingLevel: 'LOW', backgroundReasoning: true });
  });

  it('replaces MINIMAL, which extended thinking rejects', () => {
    expect(
      geminiLiveThinking('gemini-3.8-live-extended-thinking', 'minimal'),
    ).toMatchObject({
      thinkingLevel: 'LOW',
      backgroundReasoning: true,
      adjustment: expect.stringContaining("'minimal'"),
    });
  });

  it.each([
    'gemini-3.8-live',
    'gemini-4-live-translate',
    'gemini-3.5-live-translate-preview',
    'gemini-2.5-flash-native-audio-preview-12-2025',
  ])('never sends thinkingLevel to %s', (modelId) => {
    expect(geminiLiveThinking(modelId, undefined)).toEqual({
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking(modelId, 'low')).toMatchObject({
      backgroundReasoning: false,
      adjustment: expect.stringContaining('does not accept thinkingLevel'),
    });
    expect(geminiLiveThinking(modelId, 'low')).not.toHaveProperty(
      'thinkingLevel',
    );
  });

  it('leaves the gemini-4-live default alone and honors a configured level', () => {
    expect(geminiLiveThinking('gemini-4-live', undefined)).toEqual({
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking('gemini-4-live', 'minimal')).toEqual({
      thinkingLevel: 'MINIMAL',
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking('gemini-4-live', 'high')).toEqual({
      thinkingLevel: 'HIGH',
      backgroundReasoning: true,
    });
  });

  it('keeps the gemini-live-1 fast default and reasons in the background above MINIMAL', () => {
    expect(geminiLiveThinking('gemini-live-1', undefined)).toEqual({
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking('models/gemini-live-1', 'minimal')).toEqual({
      thinkingLevel: 'MINIMAL',
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking('google/gemini-live-1', 'low')).toEqual({
      thinkingLevel: 'LOW',
      backgroundReasoning: true,
    });
  });

  it('gives Gemini Live Duplex 1 its medium default and rejects minimal', () => {
    expect(geminiLiveThinking('gemini-live-duplex-1', undefined)).toEqual({
      thinkingLevel: 'MEDIUM',
      backgroundReasoning: true,
    });
    expect(geminiLiveThinking('gemini-live-duplex-1', 'low')).toEqual({
      thinkingLevel: 'LOW',
      backgroundReasoning: true,
    });
    expect(geminiLiveThinking('gemini-live-duplex-1', 'minimal')).toEqual({
      thinkingLevel: 'MEDIUM',
      backgroundReasoning: true,
      adjustment:
        "gemini-live-duplex-1 does not accept thinkingLevel 'minimal'; using 'medium'",
    });
  });

  it('sends a configured level to Flash Live without async tools', () => {
    expect(geminiLiveThinking('gemini-3.1-flash-live-preview', 'high')).toEqual(
      { thinkingLevel: 'HIGH', backgroundReasoning: false },
    );
  });

  it('sends only a configured level to unknown models', () => {
    expect(geminiLiveThinking('gemini-9-live', undefined)).toEqual({
      backgroundReasoning: false,
    });
    expect(geminiLiveThinking('gemini-9-live', 'medium')).toEqual({
      thinkingLevel: 'MEDIUM',
      backgroundReasoning: false,
    });
  });
});
