import { createRoute, type RouteHandler, type z } from '@hono/zod-openapi';

import type { ModuleLogger } from '@stagewise/logger';

import type { Config, McpServerConfig } from '@/config';
import { ConfigValidationError } from '@/config';
import type { Mcp } from '@/mcp';

import {
  createMcpServerBodySchema,
  errorResponseSchema,
  mcpServerNameParamSchema,
  mcpServerResponseSchema,
  mcpServersResponseSchema,
  toolCallHistoryResponseSchema,
  updateMcpServerBodySchema,
} from './schemas';

export interface McpRouteDependencies {
  config: Config;
  mcp: Mcp;
  logger: ModuleLogger;
}

// Use the API shape at the JSON boundary. SDK capabilities contain recursive
// JSONValue types that otherwise exceed Hono's serializer type recursion depth.
function serverListResponse(
  mcp: Mcp,
): z.infer<typeof mcpServersResponseSchema> {
  return { servers: mcp.getServerStatuses() };
}

// --- GET /v1/mcp-servers ---

export const getMcpServersRoute = createRoute({
  method: 'get',
  path: '/v1/mcp-servers',
  tags: ['MCP Servers'],
  summary: 'List MCP servers',
  description:
    'Returns connection status and server-advertised MCP metadata for all configured servers, including pending OAuth authorization, the last connection failure, and retry timing. Metadata is untrusted server content from the active connection; reading this route performs no discovery or external lookups. Agent-managed OAuth URLs, callback data, and credentials are never returned.',
  responses: {
    200: {
      content: {
        'application/json': { schema: mcpServersResponseSchema },
      },
      description: 'List of MCP server statuses',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function getMcpServers(
  deps: McpRouteDependencies,
): RouteHandler<typeof getMcpServersRoute> {
  return (c) => {
    return c.json(serverListResponse(deps.mcp), 200);
  };
}

// --- GET /v1/mcp-servers/{name} ---

export const getMcpServerRoute = createRoute({
  method: 'get',
  path: '/v1/mcp-servers/{name}',
  tags: ['MCP Servers'],
  summary: 'Get one MCP server',
  description:
    'Returns connection status and server-advertised MCP metadata for one server, including pending OAuth authorization. Metadata is untrusted server content from the active connection; reading this route performs no discovery or external lookups. Poll this while an authorization is in flight instead of re-issuing the authorization request.',
  request: {
    params: mcpServerNameParamSchema,
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: mcpServerResponseSchema },
      },
      description: 'MCP server status',
    },
    404: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'MCP server not found',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function getMcpServer(
  deps: McpRouteDependencies,
): RouteHandler<typeof getMcpServerRoute> {
  return (c) => {
    const { name } = c.req.valid('param');
    const server = deps.mcp
      .getServerStatuses()
      .find((status) => status.name === name);
    if (!server) {
      return c.json(
        { error: 'MCP server not found', code: 'server_not_found' },
        404,
      );
    }
    const body: z.infer<typeof mcpServerResponseSchema> = { server };
    return c.json(body, 200);
  };
}

// --- POST /v1/mcp-servers ---

export const createMcpServerRoute = createRoute({
  method: 'post',
  path: '/v1/mcp-servers',
  tags: ['MCP Servers'],
  summary: 'Add an MCP server',
  description:
    'Adds a new MCP server configuration. The body must include a non-empty "name" plus either stdio configuration or HTTP configuration. Remote HTTP servers automatically negotiate MCP OAuth when challenged unless an Authorization header is configured. With "draft": true an HTTP server is held in memory only: it is not listed, has no tools, and is saved only once its first connect through PUT /v1/mcp-servers/{name}/authorization succeeds. Any other end of that attempt (cancel, denial, expiry, failed exchange, connect error) discards it with its OAuth state. Re-adding a draft name replaces the draft. A draft must use automatic OAuth (no Authorization header) and expires after 20 minutes.',
  request: {
    body: {
      content: {
        'application/json': { schema: createMcpServerBodySchema },
      },
      required: true,
    },
  },
  responses: {
    201: {
      content: {
        'application/json': { schema: mcpServersResponseSchema },
      },
      description: 'MCP server created — returns updated server list',
    },
    400: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Invalid request body or server configuration',
    },
    409: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'A server with this name already exists',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function createMcpServer(
  deps: McpRouteDependencies,
): RouteHandler<typeof createMcpServerRoute> {
  return async (c) => {
    const body = c.req.valid('json');

    try {
      if ('draft' in body) {
        const { name, draft, ...server } = body;
        if (draft) await deps.mcp.addDraftServer(name, server);
        else await deps.config.addMcpServer(name, server);
      } else {
        const { name, ...server } = body;
        await deps.config.addMcpServer(name, server);
      }
      return c.json(serverListResponse(deps.mcp), 201);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        // Only a name in use is a conflict; anything else a draft can't
        // be, such as a missing `${env:…}` value, is the draft's own.
        if (error.code !== 'already_exists' && 'draft' in body && body.draft)
          return c.json({ error: error.message, code: 'invalid_draft' }, 400);
        return c.json({ error: error.message, code: 'server_exists' }, 409);
      }
      deps.logger.error({ error }, 'MCP server create failed');
      return c.json(
        { error: 'Failed to create MCP server', code: 'internal_error' },
        500,
      );
    }
  };
}

// --- PATCH /v1/mcp-servers/{name} ---

export const updateMcpServerRoute = createRoute({
  method: 'patch',
  path: '/v1/mcp-servers/{name}',
  tags: ['MCP Servers'],
  summary: 'Update an MCP server',
  description:
    'Updates an MCP server configuration. HTTP URL and individual header values can be changed independently. Remote HTTP servers automatically negotiate MCP OAuth when challenged unless an Authorization header is configured.',
  request: {
    params: mcpServerNameParamSchema,
    body: {
      content: {
        'application/json': { schema: updateMcpServerBodySchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: mcpServersResponseSchema },
      },
      description: 'MCP server updated — returns updated server list',
    },
    400: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Invalid request body or server configuration',
    },
    404: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'MCP server not found',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function updateMcpServer(
  deps: McpRouteDependencies,
): RouteHandler<typeof updateMcpServerRoute> {
  return async (c) => {
    const { name } = c.req.valid('param');
    const update = c.req.valid('json');

    try {
      await deps.config.mutate((latest) => {
        let server: McpServerConfig;
        if ('command' in update) {
          server = update;
        } else {
          const current = latest.mcpServers[name];
          if (!current)
            throw new ConfigValidationError('MCP server not found', {
              code: 'not_found',
            });
          if (
            'command' in current &&
            !update.url &&
            !update.headerUpdates &&
            !update.type
          ) {
            server = {
              ...current,
              ...(update.events !== undefined ? { events: update.events } : {}),
              ...(update.versionNegotiation !== undefined
                ? { versionNegotiation: update.versionNegotiation }
                : {}),
            };
          } else if ('command' in current) {
            if (!update.url)
              throw new ConfigValidationError(
                'URL is required when changing the transport to HTTP',
                { code: 'validation' },
              );
            const { headerUpdates: _headerUpdates, ...replacement } = update;
            server = { ...replacement, url: update.url };
          } else {
            const headers = { ...(current.headers ?? {}) };
            const headerUpdates = Object.entries(update.headerUpdates ?? {});
            for (const [key, value] of headerUpdates) {
              if (value !== null) continue;
              const existingKey = Object.keys(headers).find(
                (storedKey) => storedKey.toLowerCase() === key.toLowerCase(),
              );
              if (existingKey) delete headers[existingKey];
            }
            for (const [key, value] of headerUpdates) {
              if (value === null) continue;
              const existingKey = Object.keys(headers).find(
                (storedKey) => storedKey.toLowerCase() === key.toLowerCase(),
              );
              if (existingKey) delete headers[existingKey];
              headers[key] = value;
            }
            const { headerUpdates: _headerUpdates, ...httpUpdate } = update;
            server = { ...current, ...httpUpdate, headers };
            if (Object.keys(headers).length === 0) delete server.headers;
          }
        }

        if (!('command' in server)) delete server.approvalRequired;

        const existing = latest.mcpServers[name];
        if (!existing)
          throw new ConfigValidationError('MCP server not found', {
            code: 'not_found',
          });
        if (existing.addedAt) server = { ...server, addedAt: existing.addedAt };
        return {
          ...latest,
          mcpServers: { ...latest.mcpServers, [name]: server },
        };
      });
      return c.json(serverListResponse(deps.mcp), 200);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        if (error.code === 'not_found')
          return c.json(
            { error: error.message, code: 'server_not_found' },
            404,
          );
        return c.json(
          { error: 'Invalid MCP server configuration', code: 'invalid_config' },
          400,
        );
      }
      deps.logger.error({ error }, 'MCP server update failed');
      return c.json(
        { error: 'Failed to update MCP server', code: 'internal_error' },
        500,
      );
    }
  };
}

// --- DELETE /v1/mcp-servers/{name} ---

export const deleteMcpServerRoute = createRoute({
  method: 'delete',
  path: '/v1/mcp-servers/{name}',
  tags: ['MCP Servers'],
  summary: 'Remove an MCP server',
  description:
    'Removes an MCP server, cancels authorization, deletes local OAuth credentials, and attempts token revocation when the provider supports it.',
  request: {
    params: mcpServerNameParamSchema,
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: mcpServersResponseSchema },
      },
      description: 'MCP server removed — returns updated server list',
    },
    404: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'MCP server not found',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function deleteMcpServer(
  deps: McpRouteDependencies,
): RouteHandler<typeof deleteMcpServerRoute> {
  return async (c) => {
    const { name } = c.req.valid('param');

    try {
      await deps.mcp.removeServer(name);
      return c.json(serverListResponse(deps.mcp), 200);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        return c.json({ error: error.message, code: 'server_not_found' }, 404);
      }
      deps.logger.error({ error }, 'MCP server delete failed');
      return c.json(
        { error: 'Failed to delete MCP server', code: 'internal_error' },
        500,
      );
    }
  };
}

// --- GET /v1/mcp-servers/{name}/tool-calls ---

export const getMcpToolCallHistoryRoute = createRoute({
  method: 'get',
  path: '/v1/mcp-servers/{name}/tool-calls',
  tags: ['MCP Servers'],
  summary: 'Get tool call history',
  description:
    'Returns the recorded history of tool calls made to MCP servers. When a name is provided, results are filtered to that namespace.',
  request: {
    params: mcpServerNameParamSchema,
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: toolCallHistoryResponseSchema },
      },
      description: 'Tool call history (filtered by namespace)',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function getMcpToolCallHistory(
  deps: McpRouteDependencies,
): RouteHandler<typeof getMcpToolCallHistoryRoute> {
  // biome-ignore lint/suspicious/noExplicitAny: RouteHandler generic causes TS2589 type instantiation depth exceeded
  return ((c: any) => {
    const { name } = c.req.valid('param') as { name: string };
    const history = deps.mcp.getToolCallHistory();
    const filtered = history.filter((record) => record.namespace === name);
    return c.json({ toolCalls: filtered }, 200);
  }) as RouteHandler<typeof getMcpToolCallHistoryRoute>;
}

export const approveMcpServerRoute = createRoute({
  method: 'post',
  path: '/v1/mcp-servers/{name}/approve',
  tags: ['MCP Servers'],
  summary: 'Approve a pending HTTP MCP server',
  request: { params: mcpServerNameParamSchema },
  responses: {
    ...getMcpServerRoute.responses,
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Not an HTTP server',
    },
  },
});
export function approveMcpServer(
  deps: McpRouteDependencies,
): RouteHandler<typeof approveMcpServerRoute> {
  return async (c) => {
    const { name } = c.req.valid('param');
    try {
      await deps.config.mutate((current) => {
        const server = current.mcpServers[name];
        if (!server)
          throw new ConfigValidationError('MCP server not found', {
            code: 'not_found',
          });
        if ('command' in server)
          throw new ConfigValidationError('Only HTTP servers can be approved', {
            code: 'validation',
          });
        const { approvalRequired: _approvalRequired, ...approved } = server;
        return {
          ...current,
          mcpServers: { ...current.mcpServers, [name]: approved },
        };
      });
      const server = deps.mcp
        .getServerStatuses()
        .find((server) => server.name === name);
      if (!server)
        return c.json(
          { error: 'MCP server not found', code: 'server_not_found' },
          404,
        );
      const body: z.infer<typeof mcpServerResponseSchema> = { server };
      return c.json(body, 200);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        if (error.code === 'not_found')
          return c.json(
            { error: error.message, code: 'server_not_found' },
            404,
          );
        return c.json({ error: error.message, code: 'invalid_config' }, 400);
      }
      deps.logger.error({ error }, 'MCP server approval failed');
      return c.json(
        { error: 'Failed to approve MCP server', code: 'internal_error' },
        500,
      );
    }
  };
}
