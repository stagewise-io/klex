import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import type { ExtendedUIMessage } from '../message-types';
import { convertToModelMessagesExtended } from './convert-to-model-messages';
import {
  MAX_HISTORY_SANDBOX_IMAGES,
  MAX_PROJECTED_SANDBOX_IMAGES,
  measureSandboxOutput,
  OMITTED_ATTACHMENT,
  projectSandboxToolMedia,
} from './project-sandbox-media';

const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function toolMessage(toolName: string, value: unknown): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName,
        output: { type: 'json', value: value as never },
      },
    ],
  };
}

function output(message: ModelMessage | undefined) {
  if (message?.role !== 'tool') throw new Error('Expected tool message');
  const part = message.content[0];
  if (part?.type !== 'tool-result') throw new Error('Expected tool result');
  return part.output;
}

describe('projectSandboxToolMedia', () => {
  it('keeps an own __proto__ key in projected results', () => {
    const value = JSON.parse(
      `{"__proto__":{"kept":true},"content":[{"type":"image","mimeType":"image/png","data":"${PIXEL}"}]}`,
    );
    const [message] = projectSandboxToolMedia([
      toolMessage('runInSandbox', value),
    ]);
    const result = output(message);
    if (result.type !== 'content') throw new Error('Expected content output');
    const first = result.value[0];
    if (first?.type !== 'text') throw new Error('Expected text item');
    expect(first.text).toContain('"__proto__":{"kept":true}');
  });

  it('turns MCP image content into native image parts', () => {
    const [message] = projectSandboxToolMedia([
      toolMessage('runInSandbox', {
        content: [
          { type: 'text', text: 'Clicked.' },
          { type: 'image', mimeType: 'image/jpeg', data: PIXEL },
        ],
      }),
    ]);
    expect(output(message)).toEqual({
      type: 'content',
      value: [
        {
          type: 'text',
          text: `${JSON.stringify({
            content: [
              { type: 'text', text: 'Clicked.' },
              { type: 'image', mimeType: 'image/jpeg', attachment: 1 },
            ],
          })}\n\nImages referenced by "attachment" follow in order.`,
        },
        { type: 'text', text: 'Attachment 1:' },
        {
          type: 'file',
          mediaType: 'image/jpeg',
          data: { type: 'data', data: PIXEL },
        },
      ],
    });
  });

  it('projects image resource blobs and nested emissions', () => {
    const [message] = projectSandboxToolMedia([
      toolMessage('runInSandbox', [
        'before',
        {
          contents: [
            {
              type: 'resource',
              resource: {
                uri: 'desktop://screen',
                mimeType: 'image/png',
                blob: PIXEL,
              },
            },
          ],
        },
      ]),
    ]);
    const result = output(message);
    expect(result.type).toBe('content');
    if (result.type !== 'content') return;
    expect(result.value[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(
        '{"uri":"desktop://screen","mimeType":"image/png","attachment":1}',
      ),
    });
    expect(result.value.at(-1)).toMatchObject({
      type: 'file',
      mediaType: 'image/png',
    });
  });

  it('leaves other tools, non-image media and invalid base64 untouched', () => {
    const messages = [
      toolMessage('otherTool', {
        content: [{ type: 'image', mimeType: 'image/png', data: PIXEL }],
      }),
      toolMessage('runInSandbox', {
        content: [
          { type: 'image', mimeType: 'text/html', data: PIXEL },
          { type: 'image', mimeType: 'image/png', data: 'not base64!' },
          { type: 'audio', mimeType: 'audio/wav', data: PIXEL },
        ],
      }),
    ];
    expect(projectSandboxToolMedia(messages)).toEqual(messages);
  });

  it('bounds the number of projected images', () => {
    const images = Array.from(
      { length: MAX_PROJECTED_SANDBOX_IMAGES + 2 },
      () => ({ type: 'image', mimeType: 'image/png', data: PIXEL }),
    );
    const result = output(
      projectSandboxToolMedia([toolMessage('runInSandbox', images)])[0],
    );
    if (result.type !== 'content') throw new Error('Expected content');
    expect(result.value.filter((item) => item.type === 'file')).toHaveLength(
      MAX_PROJECTED_SANDBOX_IMAGES,
    );
    expect(result.value[0]).toMatchObject({
      text: expect.stringContaining(PIXEL),
    });
  });

  it('measures results as projected, excluding attached image payloads', () => {
    const value = {
      content: [
        { type: 'text', text: 'Clicked.' },
        { type: 'image', mimeType: 'image/jpeg', data: PIXEL },
      ],
    };
    const [message] = projectSandboxToolMedia([
      toolMessage('runInSandbox', value),
    ]);
    const result = output(message);
    if (result.type !== 'content') throw new Error('Expected content output');
    const first = result.value[0];
    if (first?.type !== 'text') throw new Error('Expected text item');
    const projectedJson = first.text.split('\n\n')[0] ?? '';
    expect(measureSandboxOutput(value)).toEqual({
      textBytes: Buffer.byteLength(projectedJson),
      imageBytes: PIXEL.length,
      images: 1,
    });
    expect(measureSandboxOutput('plain')).toEqual({
      textBytes: 7,
      imageBytes: 0,
      images: 0,
    });
  });

  it('measures images beyond the projection bound as text', () => {
    const image = { type: 'image', mimeType: 'image/png', data: PIXEL };
    const full = measureSandboxOutput(image, MAX_PROJECTED_SANDBOX_IMAGES);
    expect(full).toEqual({
      textBytes: Buffer.byteLength(JSON.stringify(image)),
      imageBytes: 0,
      images: 0,
    });
    expect(
      measureSandboxOutput(image, MAX_PROJECTED_SANDBOX_IMAGES - 1).images,
    ).toBe(1);
  });

  it('replays only the newest images from history', () => {
    const results = MAX_HISTORY_SANDBOX_IMAGES + 3;
    const messages = projectSandboxToolMedia(
      Array.from({ length: results }, (_, index) =>
        toolMessage('runInSandbox', {
          step: index,
          content: [
            { type: 'image', mimeType: 'image/png', data: PIXEL },
            ...(index === 3
              ? [{ type: 'image', mimeType: 'image/png', data: PIXEL }]
              : []),
          ],
        }),
      ),
    );
    const outputs = messages.map(output);
    expect(outputs.slice(4).every((item) => item.type === 'content')).toBe(
      true,
    );
    expect(outputs[3]).toMatchObject({ type: 'content' });
    expect(JSON.stringify(outputs[3])).toContain(OMITTED_ATTACHMENT);
    for (const item of outputs.slice(0, 3)) {
      expect(item).toEqual({
        type: 'json',
        value: expect.objectContaining({
          content: [
            {
              type: 'image',
              mimeType: 'image/png',
              attachment: OMITTED_ATTACHMENT,
            },
          ],
        }),
      });
    }
    const files = outputs.flatMap((item) =>
      item.type === 'content'
        ? item.value.filter((part) => part.type === 'file')
        : [],
    );
    expect(files).toHaveLength(MAX_HISTORY_SANDBOX_IMAGES);
    expect(JSON.stringify(outputs.slice(0, 3))).not.toContain(
      PIXEL.slice(0, 40),
    );
  });

  it('applies during model message conversion', async () => {
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Look.' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-runInSandbox',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { code: 'return await mcp.machine.desktop_screenshot({})' },
            output: {
              content: [{ type: 'image', mimeType: 'image/jpeg', data: PIXEL }],
            },
          },
        ],
      },
    ] as unknown as ExtendedUIMessage[];
    const messages = await convertToModelMessagesExtended(history, {});
    const tool = messages.find((message) => message.role === 'tool');
    expect(output(tool)).toMatchObject({
      type: 'content',
      value: expect.arrayContaining([
        expect.objectContaining({ type: 'file', mediaType: 'image/jpeg' }),
      ]),
    });
  });
});
