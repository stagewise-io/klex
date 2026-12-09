import { createOpenResponses } from '@ai-sdk/open-responses';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { isContextOverflowError } from '@/utils/llm';

import type { ExtendedUIMessage } from '../message-types';
import { testLogger as logger } from '../test-helpers';
import { convertToModelMessagesExtended } from './convert-to-model-messages';
import { runStreamedGeneration } from './run-streamed-generation';

/** A 1x1 grayscale PNG. */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
/** Lost one character, as the sandbox images on the nightly bot did. */
const TRUNCATED = PNG.slice(0, 30) + PNG.slice(31);
/** Correctly padded, but IHDR's filter method byte is damaged. */
const CORRUPT = (() => {
  const bytes = Buffer.from(PNG, 'base64');
  bytes[27] = 0xff;
  return bytes.toString('base64');
})();

/** A replayed session holding both kinds of broken image. */
const history: ExtendedUIMessage[] = [
  {
    id: 'user-1',
    role: 'user',
    parts: [
      { type: 'text', text: 'Here is the screenshot.' },
      {
        type: 'file',
        mediaType: 'image/png',
        url: `data:image/png;base64,${TRUNCATED}`,
      },
    ],
  },
  {
    id: 'assistant-1',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'runInSandbox',
        toolCallId: 'sandbox-1',
        state: 'output-available',
        input: { code: 'return chart()' },
        output: {
          content: [
            { type: 'text', text: 'Rendered chart' },
            { type: 'image', mimeType: 'image/png', data: CORRUPT },
          ],
        },
      },
      { type: 'text', text: 'Here is the chart.' },
    ],
  },
  {
    id: 'user-2',
    role: 'user',
    parts: [{ type: 'text', text: 'Thanks, continue.' }],
  },
];

/** Captures request bodies and answers like a provider rejecting them. */
function capturingFetch() {
  const bodies: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(
      JSON.stringify({ error: { message: 'captured', type: 'test' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  });
  return { bodies, fetch: fetch as unknown as typeof globalThis.fetch };
}

async function generate(model: LanguageModel, contextSize?: number) {
  const modelMessages = await convertToModelMessagesExtended(history, {});
  return runStreamedGeneration({
    model,
    tools: {},
    modelMessages,
    onUpdate: () => {},
    abortSignal: new AbortController().signal,
    logger,
    modelContext: { providerType: 'test', providerId: 'test', modelId: 'test' },
    sessionId: 'outgoing-request-guard-test',
    compacted: false,
    basePrompt: 'Test replay.',
    ...(contextSize !== undefined && { contextSize }),
  });
}

describe.each([
  [
    'open-responses (Klex Cloud)',
    (fetch: typeof globalThis.fetch) =>
      createOpenResponses({
        name: 'klex-cloud',
        url: 'https://gateway.test/v1/responses',
        apiKey: 'test',
        fetch,
      }).languageModel('gpt-test'),
  ],
  [
    'openai (OpenAI provider)',
    (fetch: typeof globalThis.fetch) =>
      createOpenAI({
        baseURL: 'https://gateway.test/v1',
        apiKey: 'test',
        fetch,
      }).languageModel('gpt-test'),
  ],
] as const)('replaying unreadable images through %s', (_name, provider) => {
  it('sends a note instead of image data the provider would reject', async () => {
    const { bodies, fetch } = capturingFetch();
    await generate(provider(fetch)).catch(() => undefined);
    expect(bodies).toHaveLength(1);
    const body = bodies[0] ?? '';
    expect(body).not.toContain(TRUNCATED);
    expect(body).not.toContain(CORRUPT);
    expect(body).not.toContain('input_image');
    expect(body).toContain(
      'Image omitted: the image/png data is unreadable (invalid base64',
    );
    expect(body).toContain(
      'Image omitted: the image/png data is unreadable (corrupt PNG chunk (CRC mismatch))',
    );
    expect(body).toContain('Thanks, continue.');
  });

  it('does not send a request that clearly exceeds the context window', async () => {
    const { fetch } = capturingFetch();
    const error = await generate(provider(fetch), 100).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(isContextOverflowError(error)).toBe(true);
  });
});
