import { createRoute, type RouteHandler } from '@hono/zod-openapi';

import type { ModuleLogger } from '@stagewise/logger';

import { type Config, ConfigValidationError } from '@/config';
import type { ProviderRegistry } from '@/provider-registry';

import {
  agentIdentityPatchSchema,
  agentIdentityResponseSchema,
  aiDisclosureSettingsSchema,
  errorResponseSchema,
  mcpSettingsSchema,
  modelSelectionPatchResponseSchema,
  modelSelectionPatchSchema,
  modelSelectionSchema,
  timezoneSettingsSchema,
} from './schemas';

export interface SettingsRouteDependencies {
  config: Config;
  providerRegistry: ProviderRegistry;
  logger: ModuleLogger;
  timezone: string;
}

export const getAgentIdentityRoute = createRoute({
  method: 'get',
  path: '/v1/settings/agent',
  tags: ['Settings'],
  summary: 'Get agent identity',
  description: "Returns the agent's official display name.",
  responses: {
    200: {
      content: {
        'application/json': { schema: agentIdentityResponseSchema },
      },
      description: 'Agent identity',
    },
  },
});

export function getAgentIdentity(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof getAgentIdentityRoute> {
  return (c) =>
    c.json(
      {
        officialName: deps.config.get().officialName,
        allowAutonomousMcpServers:
          deps.config.get().allowAutonomousMcpServers !== false,
      },
      200,
    );
}

export const patchAgentIdentityRoute = createRoute({
  method: 'patch',
  path: '/v1/settings/agent',
  tags: ['Settings'],
  summary: 'Update agent identity',
  description: "Updates the agent's official display name.",
  request: {
    body: {
      content: {
        'application/json': { schema: agentIdentityPatchSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: agentIdentityResponseSchema },
      },
      description: 'Updated agent identity',
    },
    400: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Invalid official name',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function patchAgentIdentity(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof patchAgentIdentityRoute> {
  return async (c) => {
    const patch = c.req.valid('json');

    try {
      const config = await deps.config.mutate((current) => ({
        ...current,
        ...patch,
      }));
      return c.json(
        {
          officialName: config.officialName,
          allowAutonomousMcpServers: config.allowAutonomousMcpServers !== false,
        },
        200,
      );
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        return c.json({ error: error.message, code: 'invalid_request' }, 400);
      }
      deps.logger.error({ error }, 'Agent identity update failed');
      return c.json(
        { error: 'Failed to update agent identity', code: 'internal_error' },
        500,
      );
    }
  };
}

export const getModelSelectionRoute = createRoute({
  method: 'get',
  path: '/v1/settings/model-selection',
  tags: ['Settings'],
  summary: 'Get model selection',
  description:
    'Returns the current model selection for chat, compaction, memory, image-vision, audio-listening, and voice purposes.',
  responses: {
    200: {
      content: {
        'application/json': { schema: modelSelectionSchema },
      },
      description: 'Current model selection',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function getModelSelection(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof getModelSelectionRoute> {
  return (c) => {
    return c.json(deps.config.get().modelSelection, 200);
  };
}

export const patchModelSelectionRoute = createRoute({
  method: 'patch',
  path: '/v1/settings/model-selection',
  tags: ['Settings'],
  summary: 'Update model selection',
  description:
    'Partially updates the model selection. Only provided fields are updated; omitted fields preserve their current values. Each model ID is validated against configured providers and endpoints — unknown providers or endpoints are rejected with 400. Model IDs that reference a valid provider/endpoint but are not declared in knownModels are accepted with a warning.',
  request: {
    body: {
      content: {
        'application/json': { schema: modelSelectionPatchSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        'application/json': { schema: modelSelectionPatchResponseSchema },
      },
      description: 'Updated model selection with optional warnings',
    },
    400: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description:
        'Invalid model selection, unknown provider, or unknown endpoint',
    },
    500: {
      content: {
        'application/json': { schema: errorResponseSchema },
      },
      description: 'Internal server error',
    },
  },
});

export function patchModelSelection(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof patchModelSelectionRoute> {
  return async (c) => {
    const patch = c.req.valid('json');

    const result = await deps.providerRegistry.updateModelSelection(patch);
    if (result.ok) {
      return c.json(
        { ...result.value.selection, warnings: [...result.value.warnings] },
        200,
      );
    }
    if (result.code !== 'internal_error') {
      return c.json({ error: result.message, code: 'invalid_request' }, 400);
    }
    deps.logger.error(
      { error: result.message },
      'Model selection update failed',
    );
    return c.json(
      { error: 'Failed to update model selection', code: 'internal_error' },
      500,
    );
  };
}

// --- Timezone settings ---

export const getTimezoneRoute = createRoute({
  method: 'get',
  path: '/v1/settings/timezone',
  tags: ['Settings'],
  summary: 'Get timezone setting',
  description:
    'Returns the timezone resolved when Klex started. Runtime config changes take effect only after restart.',
  responses: {
    200: {
      content: {
        'application/json': { schema: timezoneSettingsSchema },
      },
      description: 'Startup timezone setting',
    },
  },
});

export function getTimezone(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof getTimezoneRoute> {
  return (c) => c.json({ timezone: deps.timezone }, 200);
}

export const getMcpSettingsRoute = createRoute({
  method: 'get',
  path: '/v1/settings/mcp',
  tags: ['Settings'],
  summary: 'Get autonomous MCP server policy',
  responses: {
    200: {
      content: { 'application/json': { schema: mcpSettingsSchema } },
      description: 'MCP policy',
    },
  },
});
export function getMcpSettings(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof getMcpSettingsRoute> {
  return (c) =>
    c.json(
      {
        allowAutonomousMcpServers:
          deps.config.get().allowAutonomousMcpServers !== false,
      },
      200,
    );
}
export const patchMcpSettingsRoute = createRoute({
  method: 'patch',
  path: '/v1/settings/mcp',
  tags: ['Settings'],
  summary: 'Update autonomous MCP server policy',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: mcpSettingsSchema } },
    },
  },
  responses: {
    ...getMcpSettingsRoute.responses,
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Invalid MCP policy',
    },
    500: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Internal server error',
    },
  },
});
export function patchMcpSettings(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof patchMcpSettingsRoute> {
  return async (c) => {
    const patch = c.req.valid('json');
    try {
      const config = await deps.config.mutate((current) => ({
        ...current,
        ...patch,
      }));
      return c.json(
        { allowAutonomousMcpServers: config.allowAutonomousMcpServers },
        200,
      );
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        return c.json({ error: error.message, code: 'invalid_request' }, 400);
      }
      deps.logger.error({ error }, 'MCP policy update failed');
      return c.json(
        { error: 'Failed to update MCP policy', code: 'internal_error' },
        500,
      );
    }
  };
}

export const getAiDisclosureSettingsRoute = createRoute({
  method: 'get',
  path: '/v1/settings/ai-disclosure',
  tags: ['Settings'],
  summary: 'Get AI disclosure setting',
  responses: {
    200: {
      content: { 'application/json': { schema: aiDisclosureSettingsSchema } },
      description: 'AI disclosure setting',
    },
  },
});
export function getAiDisclosureSettings(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof getAiDisclosureSettingsRoute> {
  return (c) =>
    c.json(
      {
        aiDisclosure: deps.config.get().aiDisclosure === true,
      },
      200,
    );
}
export const patchAiDisclosureSettingsRoute = createRoute({
  method: 'patch',
  path: '/v1/settings/ai-disclosure',
  tags: ['Settings'],
  summary: 'Update AI disclosure setting',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: aiDisclosureSettingsSchema } },
    },
  },
  responses: {
    ...getAiDisclosureSettingsRoute.responses,
    400: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Invalid AI disclosure setting',
    },
    500: {
      content: { 'application/json': { schema: errorResponseSchema } },
      description: 'Internal server error',
    },
  },
});
export function patchAiDisclosureSettings(
  deps: SettingsRouteDependencies,
): RouteHandler<typeof patchAiDisclosureSettingsRoute> {
  return async (c) => {
    const patch = c.req.valid('json');
    try {
      const config = await deps.config.mutate((current) => ({
        ...current,
        ...patch,
      }));
      return c.json({ aiDisclosure: config.aiDisclosure }, 200);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        return c.json({ error: error.message, code: 'invalid_request' }, 400);
      }
      deps.logger.error({ error }, 'AI disclosure setting update failed');
      return c.json(
        {
          error: 'Failed to update AI disclosure setting',
          code: 'internal_error',
        },
        500,
      );
    }
  };
}
