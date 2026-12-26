import { createRoute, type RouteHandler, z } from '@hono/zod-openapi';

import { type Soul, SoulError } from '@/session/chat/extensions/soul';
import {
  soulFailureSchema,
  soulStatusSchema,
} from '@/session/chat/extensions/soul/failure';

import { errorResponseSchema } from './schemas';

const soulErrorSchema = errorResponseSchema.extend({
  failure: soulFailureSchema.optional(),
});

export interface SoulRouteDependencies {
  soul: Soul;
  soulAbortSignal?: AbortSignal;
}

const soulSchema = z.string().min(1).max(10_000);
const bodySchema = z.object({
  instructions: z.string().trim().min(1).max(10_000),
});
const request = {
  body: {
    content: { 'application/json': { schema: bodySchema } },
    required: true,
  },
};
const failureResponses = {
  400: {
    content: { 'application/json': { schema: errorResponseSchema } },
    description: 'Invalid instructions',
  },
  404: {
    content: { 'application/json': { schema: errorResponseSchema } },
    description: 'PATCH requires an existing soul',
  },
  409: {
    content: { 'application/json': { schema: errorResponseSchema } },
    description:
      'Another operation is in progress or the soul changed during generation',
  },
  502: {
    content: { 'application/json': { schema: soulErrorSchema } },
    description:
      'Soul generation failed after three attempts; saved soul is unchanged',
  },
  503: {
    content: { 'application/json': { schema: soulErrorSchema } },
    description: 'No chat model configured or request cancelled',
  },
  500: {
    content: { 'application/json': { schema: errorResponseSchema } },
    description: 'Failed to read or save the soul',
  },
};

export const getSoulRoute = createRoute({
  method: 'get',
  path: '/v1/soul',
  tags: ['Soul'],
  deprecated: true,
  summary: 'Read Self Character and Job as Markdown',
  responses: {
    200: {
      content: { 'application/json': { schema: z.string().nullable() } },
      description: 'Character and Job only, or null when absent',
    },
    500: failureResponses[500],
  },
});

export const getSoulStatusRoute = createRoute({
  method: 'get',
  path: '/v1/soul/status',
  tags: ['Soul'],
  deprecated: true,
  summary: 'Read the unresolved soul generation failure',
  responses: {
    200: {
      content: { 'application/json': { schema: soulStatusSchema } },
      description: 'Latest failure, cleared by a successful soul write',
    },
    500: failureResponses[500],
  },
});
export function getSoulStatus(
  deps: SoulRouteDependencies,
): RouteHandler<typeof getSoulStatusRoute> {
  return async (c) => c.json(await deps.soul.getStatus(), 200);
}

export const createSoulRoute = createRoute({
  method: 'post',
  path: '/v1/soul',
  tags: ['Soul'],
  deprecated: true,
  summary: 'Set Self Character and Job from administrator instructions',
  description:
    'Uses a one-shot chat model call with up to three attempts in configured model order, each bounded to 60 seconds. Does not start a chat session. Always generates from scratch without the old soul in model input, saving Character and any supplied Job only after generation succeeds. An omitted Job preserves the existing assignment.',
  request,
  responses: {
    201: {
      content: { 'application/json': { schema: soulSchema } },
      description: 'The newly generated and saved soul document',
    },
    ...failureResponses,
  },
});

export const patchSoulRoute = createRoute({
  method: 'patch',
  path: '/v1/soul',
  tags: ['Soul'],
  deprecated: true,
  summary: 'Update or optimize Self Character and Job',
  description:
    'Includes only the existing Character and Job and requested changes in a one-shot chat model call. Empty, whitespace-only, or omitted instructions optimize Character while preserving Job. Requires an existing soul. Uses up to three attempts in configured model order, each bounded to 60 seconds. Saves only a complete successful result.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            instructions: z.string().trim().max(10_000).default(''),
          }),
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: soulSchema } },
      description: 'The updated and saved soul document',
    },
    ...failureResponses,
  },
});

export const putSoulRoute = createRoute({
  deprecated: true,
  method: 'put',
  path: '/v1/soul',
  tags: ['Soul'],
  summary: 'Save a provided soul without a model call',
  description:
    'Saves the supplied Character and Job sections directly to Self without a model call. Unstructured input sets Character. Omitted sections are preserved. PUT returns the sanitized submitted document. GET returns the full current profile. Removes nested soul tags and trims the document like a generated one, then requires 1–10,000 characters that are not a fenced code block. The raw value may have up to 20,000 characters to leave room for removed tags. Clears the soul failure status, and chat turns run from the next step.',
  request: {
    body: {
      content: {
        'application/json': {
          // The 10,000-character limit applies after soul tags are removed;
          // this bound leaves room for tags and caps sanitization work.
          schema: z.object({ soul: z.string().trim().min(1).max(20_000) }),
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: soulSchema } },
      description: 'The saved soul document',
    },
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Missing, empty, oversized, or fenced soul',
    },
    409: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Another soul operation is in progress',
    },
    500: failureResponses[500],
  },
});

export function getSoul(
  deps: SoulRouteDependencies,
): RouteHandler<typeof getSoulRoute> {
  return (c) => c.json(deps.soul.get(), 200);
}

function statusFor(error: SoulError): 400 | 404 | 409 | 502 | 503 {
  switch (error.code) {
    case 'invalid_instructions':
    case 'invalid_soul':
      return 400;
    case 'soul_not_found':
      return 404;
    case 'operation_in_progress':
    case 'soul_changed':
      return 409;
    case 'generation_failed':
      return 502;
    case 'no_chat_models':
    case 'request_cancelled':
      return 503;
  }
}

export function createSoul(
  deps: SoulRouteDependencies,
): RouteHandler<typeof createSoulRoute> {
  return async (c) => {
    try {
      const soul = await deps.soul.create(
        c.req.valid('json').instructions,
        deps.soulAbortSignal
          ? AbortSignal.any([c.req.raw.signal, deps.soulAbortSignal])
          : c.req.raw.signal,
      );
      return c.json(soul, 201);
    } catch (error) {
      if (error instanceof SoulError)
        return c.json(
          {
            error: error.message,
            code: error.code,
            ...(error.failure
              ? { failure: soulFailureSchema.parse(error.failure) }
              : {}),
          },
          statusFor(error),
        );
      throw error;
    }
  };
}

export function putSoul(
  deps: SoulRouteDependencies,
): RouteHandler<typeof putSoulRoute> {
  return async (c) => {
    try {
      return c.json(await deps.soul.put(c.req.valid('json').soul), 200);
    } catch (error) {
      if (
        error instanceof SoulError &&
        (error.code === 'soul_changed' ||
          error.code === 'invalid_soul' ||
          error.code === 'operation_in_progress')
      )
        return c.json(
          { error: error.message, code: error.code },
          error.code === 'invalid_soul' ? 400 : 409,
        );
      throw error;
    }
  };
}

export function patchSoul(
  deps: SoulRouteDependencies,
): RouteHandler<typeof patchSoulRoute> {
  return async (c) => {
    try {
      const soul = await deps.soul.update(
        c.req.valid('json').instructions,
        deps.soulAbortSignal
          ? AbortSignal.any([c.req.raw.signal, deps.soulAbortSignal])
          : c.req.raw.signal,
      );
      return c.json(soul, 200);
    } catch (error) {
      if (error instanceof SoulError)
        return c.json(
          {
            error: error.message,
            code: error.code,
            ...(error.failure
              ? { failure: soulFailureSchema.parse(error.failure) }
              : {}),
          },
          statusFor(error),
        );
      throw error;
    }
  };
}
