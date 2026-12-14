import { createRoute, type RouteHandler, z } from '@hono/zod-openapi';
import type { Context } from 'hono';

import {
  type Diagnostics,
  DiagnosticsAccessDisabledError,
  type DiagnosticsReader,
  DiagnosticsTokenError,
  type DiagnosticsTokenVerifier,
} from '@/diagnostics';

import { errorResponseSchema } from './schemas';

export interface DiagnosticsRouteDependencies {
  diagnostics: Diagnostics;
  diagnosticsTokens: DiagnosticsTokenVerifier;
}

const isoDateTime = z.iso.datetime({ offset: true });

const accessGrantSchema = z.object({
  enabled: z.boolean(),
  expiresAt: z.string().nullable(),
  updatedAt: z.string(),
});

const accessStateSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(['permanent', 'time_boxed', 'off']),
    expiresAt: z.string().nullable(),
    source: z.enum(['default', 'cloud', 'local_override']),
    deploymentDefault: z.boolean(),
    disabledLocally: z.boolean(),
    grant: accessGrantSchema.nullable(),
  })
  .openapi('DiagnosticsAccess');

const setAccessBodySchema = z
  .object({
    enabled: z.boolean(),
    expiresAt: isoDateTime.nullable().optional(),
  })
  .strict();

const causeEntrySchema = z.object({
  type: z.string(),
  code: z.union([z.string(), z.number()]).optional(),
  statusCode: z.number().optional(),
  message: z.string().optional(),
  frames: z.array(z.string()),
});

const contextSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

const issueGroupSchema = z.object({
  fingerprint: z.string(),
  kind: z.string(),
  severity: z.enum(['blocking', 'degraded', 'transient']),
  component: z.string(),
  category: z.string().nullable(),
  code: z.union([z.string(), z.number()]).nullable(),
  status: z.enum(['open', 'resolved', 'unscoped']),
  count: z.number().int(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  lastResolvedAt: z.string().nullable(),
  scopes: z.array(z.string()),
  sample: z.object({
    at: z.string(),
    scope: z.string().nullable(),
    cause: z.array(causeEntrySchema),
    context: contextSchema,
  }),
});

const accessLogEntrySchema = z.object({
  at: z.string(),
  adminId: z.string(),
  adminEmail: z.string().nullable(),
  reason: z.string(),
  tokenId: z.string(),
  route: z.enum(['issues', 'debug_log']),
});

const issuesResponseSchema = z
  .object({
    issues: z.array(issueGroupSchema),
    accessLog: z.array(accessLogEntrySchema),
    retainedSince: z.string().nullable(),
  })
  .openapi('DiagnosticsIssues');

const debugLogEntrySchema = z.object({
  time: z.string(),
  level: z.string(),
  logger: z.string(),
  message: z.string().nullable(),
  fields: z.record(z.string(), z.unknown()),
});

const debugLogResponseSchema = z
  .object({
    entries: z.array(debugLogEntrySchema),
    truncated: z.boolean(),
    retainedSince: z.string().nullable(),
  })
  .openapi('DiagnosticsDebugLog');

const authorizationHeaderSchema = z.object({
  authorization: z.string().optional().openapi({
    description:
      'Bearer token minted by Klex Cloud for a platform admin: scope diagnostics:read, platform_admin true, audience urn:stagewise:agent:<bot client id>, at most 15 minutes long.',
  }),
});

const issuesQuerySchema = z.object({
  since: isoDateTime.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const debugLogQuerySchema = z
  .object({
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    minLevel: z
      .enum(['debug', 'info', 'warn', 'error', 'fatal'])
      .default('debug'),
    tail: z.coerce.number().int().min(1).max(5_000).default(500),
  })
  .refine(
    ({ from, to }) => !from || !to || Date.parse(from) <= Date.parse(to),
    'from must not be after to',
  );

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
});

const readResponses = {
  400: json(errorResponseSchema, 'Invalid query parameters'),
  401: json(
    errorResponseSchema,
    'Missing, invalid or expired Cloud token (code invalid_token)',
  ),
  403: json(
    errorResponseSchema,
    'Diagnostics access is off (code diagnostics_access_disabled) or the token lacks the platform-admin diagnostics grant (code insufficient_scope)',
  ),
  500: json(errorResponseSchema, 'Internal server error'),
  503: json(
    errorResponseSchema,
    'Klex Cloud signing keys could not be fetched (code diagnostics_keys_unavailable); retry',
  ),
};

const ACCESS_DISABLED = {
  error: 'Diagnostics access is off for this bot',
  code: 'diagnostics_access_disabled',
} as const;

type Denial = {
  status: 401 | 403 | 503;
  body: { error: string; code: string };
};

/**
 * Checks the flag before the token, so a bot with access off never fetches
 * Cloud keys. The diagnostics module checks the flag again before reading.
 */
async function authorize(
  deps: DiagnosticsRouteDependencies,
  c: Context,
): Promise<{ reader: DiagnosticsReader } | { denial: Denial }> {
  if (!(await deps.diagnostics.getAccess()).enabled)
    return { denial: { status: 403, body: ACCESS_DISABLED } };
  try {
    return {
      reader: await deps.diagnosticsTokens.verify(
        c.req.header('authorization'),
      ),
    };
  } catch (error) {
    if (!(error instanceof DiagnosticsTokenError)) throw error;
    if (error.failure === 'unavailable')
      return {
        denial: {
          status: 503,
          body: { error: error.message, code: 'diagnostics_keys_unavailable' },
        },
      };
    const body = { error: error.message, code: error.failure };
    if (error.failure === 'insufficient_scope') {
      c.header(
        'WWW-Authenticate',
        'Bearer error="insufficient_scope", scope="diagnostics:read"',
      );
      return { denial: { status: 403, body } };
    }
    c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
    return { denial: { status: 401, body } };
  }
}

export const getDiagnosticsAccessRoute = createRoute({
  method: 'get',
  path: '/v1/diagnostics/access',
  tags: ['Diagnostics'],
  summary: 'Read the diagnostics-access flag',
  responses: {
    200: json(accessStateSchema, 'Effective access and the stored grant'),
    500: readResponses[500],
  },
});

export function getDiagnosticsAccess(
  deps: DiagnosticsRouteDependencies,
): RouteHandler<typeof getDiagnosticsAccessRoute> {
  return async (c) => c.json(await deps.diagnostics.getAccess(), 200);
}

export const putDiagnosticsAccessRoute = createRoute({
  method: 'put',
  path: '/v1/diagnostics/access',
  tags: ['Diagnostics'],
  summary: 'Set the diagnostics-access grant pushed by Klex Cloud',
  description:
    'Replaces the stored grant. `enabled: true` without `expiresAt` is permanent; with a future `expiresAt` it is time-boxed and turns off when that instant passes. `disableDiagnosticsAccess` in config.json keeps access off regardless; the response then reports `source: "local_override"`.',
  request: {
    body: {
      content: { 'application/json': { schema: setAccessBodySchema } },
      required: true,
    },
  },
  responses: {
    200: json(accessStateSchema, 'Effective access after the change'),
    400: json(errorResponseSchema, 'Invalid body or an expiry in the past'),
    500: readResponses[500],
  },
});

export function putDiagnosticsAccess(
  deps: DiagnosticsRouteDependencies,
): RouteHandler<typeof putDiagnosticsAccessRoute> {
  return async (c) => {
    const { enabled, expiresAt = null } = c.req.valid('json');
    if (enabled && expiresAt !== null && Date.parse(expiresAt) <= Date.now())
      return c.json(
        { error: 'expiresAt must be in the future', code: 'validation_failed' },
        400,
      );
    return c.json(
      await deps.diagnostics.setAccess({ enabled, expiresAt }),
      200,
    );
  };
}

export const getDiagnosticsIssuesRoute = createRoute({
  method: 'get',
  path: '/v1/diagnostics/issues',
  tags: ['Diagnostics'],
  summary: 'List recent bot issues grouped by fingerprint',
  description:
    'Platform admins only. Every successful read appends an audit entry to issues.jsonl before data is returned.',
  request: { headers: authorizationHeaderSchema, query: issuesQuerySchema },
  responses: {
    200: json(issuesResponseSchema, 'Issue groups, most recently seen first'),
    ...readResponses,
  },
});

export function getDiagnosticsIssues(
  deps: DiagnosticsRouteDependencies,
): RouteHandler<typeof getDiagnosticsIssuesRoute> {
  return async (c) => {
    const access = await authorize(deps, c);
    if ('denial' in access)
      return c.json(access.denial.body, access.denial.status);
    const { since, limit } = c.req.valid('query');
    try {
      const result = await deps.diagnostics.readIssues(access.reader, {
        ...(since ? { since: new Date(since) } : {}),
        limit,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof DiagnosticsAccessDisabledError)
        return c.json(ACCESS_DISABLED, 403);
      throw error;
    }
  };
}

export const getDiagnosticsDebugLogRoute = createRoute({
  method: 'get',
  path: '/v1/diagnostics/debug-log',
  tags: ['Diagnostics'],
  summary: 'Read a window of the debug log',
  description:
    'Platform admins only. Returns the newest `tail` entries between `from` and `to` (both optional), oldest first; without a window this is the tail. Every successful read appends an audit entry to issues.jsonl before data is returned.',
  request: { headers: authorizationHeaderSchema, query: debugLogQuerySchema },
  responses: {
    200: json(debugLogResponseSchema, 'Debug log entries, oldest first'),
    ...readResponses,
  },
});

export function getDiagnosticsDebugLog(
  deps: DiagnosticsRouteDependencies,
): RouteHandler<typeof getDiagnosticsDebugLogRoute> {
  return async (c) => {
    const access = await authorize(deps, c);
    if ('denial' in access)
      return c.json(access.denial.body, access.denial.status);
    const { from, to, minLevel, tail } = c.req.valid('query');
    try {
      const result = await deps.diagnostics.readDebugLog(access.reader, {
        ...(from ? { from: new Date(from) } : {}),
        ...(to ? { to: new Date(to) } : {}),
        minLevel,
        tail,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof DiagnosticsAccessDisabledError)
        return c.json(ACCESS_DISABLED, 403);
      throw error;
    }
  };
}
