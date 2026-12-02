import { createOpenResponses } from '@ai-sdk/open-responses';
import { generateText, jsonSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { withNonStrictFunctionTools } from './responses-tools';

async function sentTools(wrap: boolean): Promise<unknown[]> {
  let body: { tools?: unknown[] } | undefined;
  const model = createOpenResponses({
    name: 'test',
    url: 'http://localhost/v1/responses',
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response('{}', { status: 500 });
    },
  }).languageModel('gpt-test');
  await generateText({
    model: wrap ? withNonStrictFunctionTools(model) : model,
    prompt: 'hi',
    maxRetries: 0,
    tools: {
      loadSkill: {
        inputSchema: z
          .object({ skill: z.string(), reference: z.string().optional() })
          .strict(),
      },
      strictTool: {
        inputSchema: jsonSchema({ type: 'object', properties: {} }),
        strict: true,
      },
    },
  }).catch(() => undefined);
  return body?.tools ?? [];
}

describe('withNonStrictFunctionTools', () => {
  it('sends strict: false unless a tool opts in', async () => {
    expect(await sentTools(false)).toEqual([
      expect.not.objectContaining({ strict: expect.anything() }),
      expect.objectContaining({ name: 'strictTool', strict: true }),
    ]);
    expect(await sentTools(true)).toEqual([
      expect.objectContaining({ name: 'loadSkill', strict: false }),
      expect.objectContaining({ name: 'strictTool', strict: true }),
    ]);
  });
});
