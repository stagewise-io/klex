import { createRoute, type RouteHandler, z } from '@hono/zod-openapi';

import type { ModuleLogger } from '@stagewise/logger';

import type { Mcp } from '@/mcp';

import {
  errorResponseSchema,
  mcpServerAuthorizationResultSchema,
  mcpServerNameParamSchema,
  oauthCallbackAcceptedSchema,
  oauthCallbackBodySchema,
} from './schemas';

export interface McpAuthorizationRouteDependencies {
  mcp: Mcp;
  logger: ModuleLogger;
}

// --- PUT /v1/mcp-servers/{name}/authorization ---

export const startAuthorizationRoute = createRoute({
  method: 'put',
  path: '/v1/mcp-servers/{name}/authorization',
  tags: ['MCP Servers'],
  summary: 'Start or reuse a cloud-relayed MCP OAuth authorization',
  description:
    'Drives a connection attempt for the named MCP server or draft until it produces an authorization URL or ends. Answers 200 with status "pending" plus the URL and OAuth "state", or 200 with status "already_connected" when the server connected without a sign-in (a draft is saved by then). A failed attempt answers 502 with code "connect_failed" and a fixed reason that never quotes the upstream error. Without a client body, a live pending authorization is reused. Supplying a client replaces its credentials and restarts authorization. The returned "state" and authorization URL appear in no other response. Poll GET /v1/mcp-servers/{name} for the authorization lifetime. Requires an enrolled agent with a connected Klex Cloud tunnel.',
  request: {
    params: mcpServerNameParamSchema,
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z
            .object({
              client: z
                .object({
                  clientId: z.string().trim().min(1).max(512),
                  clientSecret: z.string().trim().min(1).max(2048).optional(),
                  scope: z.string().trim().min(1).max(512).optional(),
                })
                .strict()
                .optional(),
            })
            .strict(),
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: mcpServerAuthorizationResultSchema },
      },
      description:
        'Authorization is pending user consent, or the server is already connected',
    },
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Invalid OAuth client',
    },
    404: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'MCP server not found',
    },
    409: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'MCP server cannot be authorized interactively',
    },
    502: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description:
        'The connection attempt failed (code "connect_failed"); a draft is discarded',
    },
    503: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Cloud authorization channel unavailable',
    },
    504: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'No authorization URL was produced in time',
    },
  },
});

export function startAuthorization(
  deps: McpAuthorizationRouteDependencies,
): RouteHandler<typeof startAuthorizationRoute> {
  return async (c) => {
    const { name } = c.req.valid('param');
    let result: Awaited<ReturnType<Mcp['requestAuthorization']>>;
    try {
      result = await deps.mcp.requestAuthorization(
        name,
        c.req.valid('json')?.client,
      );
    } catch {
      return c.json(
        {
          error: 'Could not configure the OAuth client',
          code: 'oauth_client_setup_failed',
        },
        503,
      );
    }

    // Never log `state` or the authorization URL: both are bearer capabilities.
    deps.logger.info(
      { serverName: name, outcome: result.outcome },
      'MCP OAuth authorization requested',
    );

    switch (result.outcome) {
      case 'pending':
        return c.json(
          {
            status: 'pending' as const,
            id: result.authorization.id,
            serverName: result.authorization.serverName,
            serverUrl: result.authorization.serverUrl,
            authorizationUrl: result.authorization.authorizationUrl,
            state: result.authorization.state,
            expiresAt: result.authorization.expiresAt,
          },
          200,
        );
      case 'not_found':
        return c.json(
          { error: 'MCP server not found', code: 'server_not_found' },
          404,
        );
      case 'approval_required':
        return c.json(
          {
            error: 'MCP server requires approval before connecting',
            code: 'approval_required',
          },
          409,
        );
      case 'unsupported_transport':
        return c.json(
          {
            error: 'stdio MCP servers do not use OAuth',
            code: 'unsupported_transport',
          },
          409,
        );
      case 'manual_credentials':
        return c.json(
          {
            error:
              'MCP server is configured with an explicit Authorization header',
            code: 'manual_credentials',
          },
          409,
        );
      case 'already_connected':
        return c.json(
          { status: 'already_connected' as const, serverName: name },
          200,
        );
      case 'not_running':
        return c.json(
          { error: 'MCP module is not started', code: 'not_running' },
          503,
        );
      case 'unavailable':
        return c.json(
          {
            error: 'Cloud authorization channel is unavailable',
            code: 'cloud_unavailable',
          },
          503,
        );
      case 'timeout':
        return c.json(
          {
            error: 'MCP server did not request authorization in time',
            code: 'authorization_timeout',
          },
          504,
        );
      case 'connect_failed':
        return c.json({ error: result.message, code: 'connect_failed' }, 502);
    }
  };
}

// --- DELETE /v1/mcp-servers/{name}/authorization ---

export const cancelAuthorizationRoute = createRoute({
  method: 'delete',
  path: '/v1/mcp-servers/{name}/authorization',
  tags: ['MCP Servers'],
  summary: 'Cancel the pending MCP OAuth authorization of a server',
  description:
    'Aborts the parked connection attempt. The MCP server returns to the authorization_required state.',
  request: {
    params: mcpServerNameParamSchema,
  },
  responses: {
    204: { description: 'Authorization canceled' },
    404: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Server has no pending authorization',
    },
  },
});

export function cancelAuthorization(
  deps: McpAuthorizationRouteDependencies,
): RouteHandler<typeof cancelAuthorizationRoute> {
  return (c) => {
    const { name } = c.req.valid('param');
    const canceled = deps.mcp.cancelAuthorization(name);
    deps.logger.info(
      { serverName: name, canceled },
      'MCP OAuth authorization cancel requested',
    );
    if (!canceled) {
      return c.json(
        {
          error: 'Pending authorization not found',
          code: 'authorization_not_found',
        },
        404,
      );
    }
    return c.body(null, 204);
  };
}

// --- POST /v1/mcp-oauth/callback ---

// Deliberately outside the mcp-servers resource: the callback is keyed by
// `state`, arrives from a browser redirect relayed by the cloud, and must be
// servable without a server name. Its path is also a compatibility contract —
// `CLOUD_OAUTH_CALLBACK_PATH` is baked into dynamic client registrations.
export const completeAuthorizationRoute = createRoute({
  method: 'post',
  path: '/v1/mcp-oauth/callback',
  tags: ['MCP Servers'],
  summary: 'Deliver OAuth callback parameters',
  description:
    'Hands the parameters of an OAuth redirect back to the parked connection attempt identified by "state". The attempt performs the code exchange itself, so the PKCE verifier and any client secret never leave the agent. Single use: a replayed, expired or unknown "state" is answered with 404.',
  request: {
    body: {
      content: {
        'application/json': { schema: oauthCallbackBodySchema },
      },
      required: true,
    },
  },
  responses: {
    202: {
      content: {
        'application/json': { schema: oauthCallbackAcceptedSchema },
      },
      description: 'Callback accepted',
    },
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Body carries neither a code nor an error',
    },
    404: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Unknown, expired or already-consumed state',
    },
  },
});

export function completeAuthorization(
  deps: McpAuthorizationRouteDependencies,
): RouteHandler<typeof completeAuthorizationRoute> {
  return (c) => {
    const body = c.req.valid('json');
    if (!body.code && !body.error) {
      return c.json(
        {
          error: 'Callback must include either "code" or "error"',
          code: 'invalid_callback',
        },
        400,
      );
    }

    const params = new URLSearchParams();
    if (body.code) params.set('code', body.code);
    if (body.error) params.set('error', body.error);
    if (body.error_description)
      params.set('error_description', body.error_description);
    if (body.iss !== undefined) params.set('iss', body.iss);
    if (body.error_uri !== undefined) params.set('error_uri', body.error_uri);

    const outcome = deps.mcp.completeAuthorization(body.state, params);
    deps.logger.info({ outcome }, 'MCP OAuth callback delivered');
    if (outcome === 'unknown') {
      return c.json(
        {
          error: 'No pending authorization for this state',
          code: 'unknown_state',
        },
        404,
      );
    }
    return c.json({ accepted: true as const }, 202);
  };
}
