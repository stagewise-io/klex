import type { ModelMessage } from 'ai';
import { expect, it } from 'vitest';

import type { ExtendedUIMessage } from '../../message-types';
import { convertToModelMessagesExtended } from '../../utils/convert-to-model-messages';
import { collectMedia, projectToolMedia } from './media-projection';

/** A 1x1 grayscale PNG. */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';

it('collects SDK and MCP tool media in order without rendering payloads', () => {
  const history: ModelMessage[] = [
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'sdk',
          toolName: 'read',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: 'caption' },
              { type: 'file-data', mediaType: 'audio/mp4', data: 'QVVESU8=' },
              {
                type: 'image-url',
                url: 'https://example.test/image?signature=SECRET',
              },
            ],
          },
        },
        {
          type: 'tool-result',
          toolCallId: 'mcp',
          toolName: 'read',
          output: {
            type: 'json',
            value: {
              content: [
                { type: 'audio', mimeType: 'audio/wav', data: 'TUNQX0FVRElP' },
                {
                  type: 'image-url',
                  url: 'https://example.test/nested?token=PRIVATE_TOKEN',
                },
                {
                  type: 'file-data',
                  mediaType: 'image/png',
                  data: PNG,
                },
              ],
            },
          },
        },
      ],
    },
  ];
  const before = structuredClone(history);
  expect(collectMedia(history)).toEqual([
    { type: 'file', mediaType: 'audio/mp4', data: 'QVVESU8=' },
    {
      type: 'image',
      image: new URL('https://example.test/image?signature=SECRET'),
    },
    { type: 'file', mediaType: 'audio/wav', data: 'TUNQX0FVRElP' },
    {
      type: 'image',
      image: new URL('https://example.test/nested?token=PRIVATE_TOKEN'),
    },
    { type: 'file', mediaType: 'image/png', data: PNG },
  ]);
  expect(history).toEqual(before);
});

it('collects nested error-json media in order without mutating history', () => {
  const history: ModelMessage[] = [
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'mcp-error',
          toolName: 'read',
          output: {
            type: 'error-json',
            value: {
              content: [
                { type: 'text', text: 'Partial result before failure' },
                {
                  type: 'audio',
                  mimeType: 'audio/wav',
                  data: 'RVJST1JfQVVESU8=',
                },
                { type: 'image', mimeType: 'image/png', data: PNG },
              ],
            },
          },
        },
      ],
    },
  ];
  const before = structuredClone(history);

  expect(collectMedia(history)).toEqual([
    { type: 'file', mediaType: 'audio/wav', data: 'RVJST1JfQVVESU8=' },
    { type: 'file', mediaType: 'image/png', data: PNG },
  ]);
  expect(history).toEqual(before);
});

it.each([
  ['image-data', 'image/png'],
  ['file-data', 'audio/wav'],
  ['file-data', 'application/pdf'],
] as const)(
  'collects SDK %s (%s) through the real UI converter and nested JSON wrappers',
  async (type, mediaType) => {
    const payload = {
      type,
      mediaType,
      data: mediaType === 'image/png' ? PNG : 'T1JJR0lOQUxfQllURVM=',
    };
    const sdk = { type: 'content', value: [payload] };
    for (const output of [
      sdk,
      { type: 'json', value: sdk },
      { type: 'error-json', value: { type: 'json', value: sdk } },
    ]) {
      const ui: ExtendedUIMessage[] = [
        {
          id: 'sdk-message',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'read',
              toolCallId: 'sdk-call',
              state: 'output-available',
              input: {},
              output,
            },
          ],
        },
      ];
      const before = structuredClone(ui);
      const converted = await convertToModelMessagesExtended(ui, {});
      expect(converted.some((message) => message.role === 'tool')).toBe(true);
      expect(collectMedia(converted)).toEqual([
        { type: 'file', mediaType, data: payload.data },
      ]);
      expect(ui).toEqual(before);
    }
  },
);

it('does not traverse arbitrary fields, metadata, or cyclic JSON envelopes', () => {
  const sdk = {
    type: 'content',
    value: [{ type: 'image-data', mediaType: 'image/png', data: 'HIDDEN' }],
  };
  const cycle: { type: 'json'; value?: unknown } = { type: 'json' };
  cycle.value = cycle;
  for (const value of [null, { metadata: sdk }, { nested: sdk }, cycle]) {
    const messages = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'unrecognized',
            toolName: 'read',
            output: { type: 'json', value },
          },
        ],
      },
    ] as ModelMessage[];
    expect(collectMedia(messages)).toEqual([]);
  }
});

it('ignores readAttachment media before and after UI conversion', async () => {
  const remote = {
    type: 'file',
    mediaType: 'image/png',
    data: {
      type: 'url',
      url: 'https://example.test/ephemeral.png?token=SECRET',
    },
  };
  expect(projectToolMedia(remote)).toBeNull();
  for (const payload of [
    remote,
    { type: 'file-data', mediaType: 'image/png', data: 'IMAGE' },
  ]) {
    const output = { type: 'content', value: [payload] };
    expect(
      collectMedia([
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'attachment',
              toolName: 'readAttachment',
              output,
            },
          ],
        },
      ] as ModelMessage[]),
    ).toEqual([]);
    const converted = await convertToModelMessagesExtended(
      [
        {
          id: 'attachment-message',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'readAttachment',
              toolCallId: 'attachment',
              state: 'output-available',
              input: {},
              output,
            },
          ],
        },
      ],
      {},
    );
    expect(converted).toContainEqual({
      role: 'tool',
      content: [
        expect.objectContaining({
          toolName: 'readAttachment',
          output: { type: 'json', value: output },
        }),
      ],
    });
    expect(collectMedia(converted)).toEqual([]);
  }
});

it('ignores non-media objects and malformed URLs', () => {
  expect(projectToolMedia({ type: 'text', text: 'caption' })).toBeNull();
  expect(
    projectToolMedia({
      type: 'file-url',
      mediaType: 'audio/mp4',
      url: 'invalid',
    }),
  ).toBeNull();
});

it('leaves out inline media a provider could not decode', () => {
  const truncated = PNG.slice(0, -1);
  const history: ModelMessage[] = [
    {
      role: 'user',
      content: [
        { type: 'image', image: truncated, mediaType: 'image/png' },
        { type: 'image', image: PNG, mediaType: 'image/png' },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'sandbox',
          toolName: 'runInSandbox',
          output: {
            type: 'json',
            value: {
              content: [
                { type: 'image', mimeType: 'image/png', data: truncated },
                { type: 'audio', mimeType: 'audio/wav', data: 'not base64!' },
              ],
            },
          },
        },
      ],
    },
  ];
  expect(collectMedia(history)).toEqual([
    { type: 'image', image: PNG, mediaType: 'image/png' },
  ]);
});
