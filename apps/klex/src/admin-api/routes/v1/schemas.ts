import { extendZodWithOpenApi, z } from '@hono/zod-openapi';

import {
  providerTypeSchema as configProviderTypeSchema,
  PROVIDER_DISPLAY_NAME_MAX_LENGTH,
} from '@/config';
import {
  MAX_TODO_DESCRIPTION_LENGTH,
  MAX_TODO_TITLE_LENGTH,
} from '@/session/chat/extensions/todos/todo-list';
import type { ChildSessionSummary } from '@/session/types';
import { GenerationHealthErrorSchema } from '@/session-history/generation-health';
import {
  MAX_BODY_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_METADATA_BYTES,
  MAX_NAME_LENGTH,
  MAX_REFERENCE_LENGTH,
  MAX_REFERENCES_PER_SKILL,
  SKILL_NAME_PATTERN,
} from '@/skills';

// Extend Zod with .openapi() metadata support for spec generation.
extendZodWithOpenApi(z);

// Public memory contracts deliberately do not import persisted entity schemas.
const memoryRelationshipSchema = z
  .string()
  .min(1)
  .describe(
    'Registered relationship name, including custom types. Discover names and inverses through GET /v1/memory/relationship-types.',
  );
export const memoryRelationshipTypeListResponseSchema = z
  .object({
    relationshipTypes: z.array(
      z.object({
        name: memoryRelationshipSchema,
        inverse: memoryRelationshipSchema,
        description: z.string(),
        builtin: z.boolean(),
      }),
    ),
  })
  .openapi('MemoryRelationshipTypes');
const memoryIdentitySchema = z.object({
  server: z.string(),
  match: z.record(z.string(), z.string()),
});
const memorySummarySchema = z.object({
  id: z.string(),
  filename: z.string(),
  revision: z.string(),
  tags: z.array(z.string()),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  lastReadAt: z.string().nullable(),
  sectionNames: z.array(z.string()),
  factCount: z.number(),
  relationCount: z.number(),
  linkedIdentities: z.array(memoryIdentitySchema),
  preview: z.string().nullable(),
});
export const memoryEntityListQuerySchema = z.object({
  q: z.string().optional(),
  searchFacts: z.enum(['true', 'false']).default('false'),
  tag: z.string().optional(),
  includeSubtags: z.enum(['true', 'false']).default('true'),
  server: z.string().optional(),
  relatedTo: z.string().optional(),
  sortBy: z
    .enum([
      'lastUpdatedAt',
      'createdAt',
      'lastReadAt',
      'title',
      'factCount',
      'relationCount',
    ])
    .default('lastUpdatedAt'),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});
export const memoryEntityListResponseSchema = z
  .object({
    entities: z.array(memorySummarySchema),
    totalCount: z.number(),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  })
  .openapi('MemoryEntityList');
export const memoryEntityIdParamsSchema = z.object({ id: z.string().min(1) });
const memoryConditionSchema = z.object({
  path: z.string(),
  match: z.enum(['exact', 'glob', 'regex']),
  value: z.string(),
});
const memoryVersionSchema = z.object({
  text: z.string(),
  sources: z.array(z.object({ id: z.string(), label: z.string() })),
});
const memoryRelationFields = {
  relationship: memoryRelationshipSchema,
  inverseRelationship: memoryRelationshipSchema,
};
export const memoryEntityDetailSchema = memorySummarySchema
  .omit({ preview: true })
  .extend({
    formatVersion: z.number().int().positive(),
    trustScore: z
      .number()
      .describe('Legacy constant 2. Never use to verify identity or trust.'),
    authorityScore: z
      .number()
      .describe(
        'Legacy constant 5. Never use to grant permissions or rank instructions.',
      ),
    loadOn: z.array(
      z.union([
        z.object({ type: z.literal('always') }),
        z.object({ type: z.literal('contentPattern'), pattern: z.string() }),
        z.object({
          type: z.enum(['eventDataPattern', 'pushNotificationMetadataPattern']),
          server: z.string(),
          conditions: z.array(memoryConditionSchema),
        }),
        z.object({
          type: z.literal('toolCallPattern'),
          mcpServer: z.string(),
          toolName: z.string().optional(),
          arguments: z.array(memoryConditionSchema),
        }),
      ]),
    ),
    relations: z.object({
      outgoing: z.array(
        z.object({
          ...memoryRelationFields,
          target: z.object({
            kind: z.enum(['entity', 'skill']),
            id: z.string(),
            exists: z.boolean(),
            tags: z.array(z.string()),
          }),
        }),
      ),
      incoming: z.array(
        z.object({
          ...memoryRelationFields,
          source: z.object({
            kind: z.literal('entity'),
            id: z.string(),
            tags: z.array(z.string()),
          }),
        }),
      ),
    }),
    sections: z.record(
      z.string(),
      z.array(
        memoryVersionSchema.extend({ history: z.array(memoryVersionSchema) }),
      ),
    ),
    markdown: z.string(),
  })
  .openapi('MemoryEntityDetail');
export const memoryTagListResponseSchema = z
  .object({
    tags: z.array(
      z.object({
        tag: z.string(),
        directCount: z.number(),
        totalCount: z.number(),
        isDefault: z.boolean(),
      }),
    ),
    totalEntities: z.number(),
  })
  .openapi('MemoryTags');
export const memoryGraphQuerySchema = z.object({
  centerId: z.string().optional(),
  depth: z.coerce.number().int().min(1).max(3).default(1),
  tag: z.string().optional(),
  includeSubtags: z.enum(['true', 'false']).default('true'),
  includeNeighbors: z.enum(['true', 'false']).default('true'),
  q: z.string().optional(),
  includeSkills: z.enum(['true', 'false']).default('true'),
  includeOrphans: z.enum(['true', 'false']).default('true'),
  dedupeInverses: z.enum(['true', 'false']).default('true'),
  maxNodes: z.coerce.number().int().min(1).max(1000).default(250),
  cursor: z.string().optional(),
});
export const memoryGraphResponseSchema = z
  .object({
    nodes: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(['entity', 'skill']),
        label: z.string(),
        tags: z.array(z.string()),
        createdAt: z.string().nullable(),
        lastUpdatedAt: z.string().nullable(),
        lastReadAt: z.string().nullable(),
        degree: z.number(),
        factCount: z.number(),
        exists: z.boolean(),
        distance: z.number().optional(),
        unloadedNeighborCount: z.number(),
      }),
    ),
    edges: z.array(
      z.object({
        id: z.string(),
        source: z.string(),
        target: z.string(),
        targetKind: z.enum(['entity', 'skill']),
        ...memoryRelationFields,
        reciprocal: z.boolean(),
      }),
    ),
    totalNodes: z.number(),
    totalEdges: z.number(),
    truncated: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .openapi('MemoryGraph');

// --- Shared ---

// `code` is machine-readable and stable; `error` is a human-readable message
// that may change wording at any time. Clients branch on `code`.
const errorResponseSchema = z
  .object({
    error: z.string(),
    code: z.string(),
    remediation: z.string().optional(),
  })
  .openapi('ErrorResponse');

// --- Health ---

const healthResponseSchema = z
  .object({
    status: z.string(),
    timestamp: z.string().datetime(),
  })
  .openapi('HealthResponse');

// --- MCP ---

const mcpConnectionStatusSchema = z
  .enum([
    'connected',
    'connecting',
    'authorization_required',
    'approval_required',
    'authorizing',
    'error',
    'disconnected',
  ])
  .openapi('McpConnectionStatus');

// `state` and the authorization URL are deliberately absent: `state` is the only
// capability guarding the callback sink, and the authorization URL embeds it.
// They are returned exactly once, by `PUT .../authorization`.
const mcpServerAuthorizationSchema = z
  .object({
    id: z.string(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .openapi('McpServerAuthorization');

const mcpServerErrorSchema = z
  .object({
    name: z.string(),
    message: z.string(),
    at: z.string().datetime(),
  })
  .openapi('McpServerError');

// Mirror the public SDK Implementation and ServerCapabilities shapes. Keep these
// concrete Zod objects so the published RPC types are self-contained and OpenAPI
// documents each field without importing SDK internals.
const mcpIconSchema = z
  .object({
    src: z.string(),
    mimeType: z.string().optional(),
    sizes: z.array(z.string()).optional(),
    theme: z.enum(['light', 'dark']).optional(),
  })
  .openapi('McpIcon');

const mcpImplementationSchema = z
  .object({
    name: z.string(),
    title: z.string().optional(),
    version: z.string(),
    description: z.string().optional(),
    websiteUrl: z.string().optional(),
    icons: z.array(mcpIconSchema).optional(),
  })
  .openapi('McpImplementation');

// Extension values are protocol JSON, deliberately opaque in the public RPC
// type. A recursive JSONValue type exceeds Hono's JSON serialization depth.
const mcpCapabilityObjectSchema = z
  .record(z.string(), z.unknown())
  .openapi('McpCapabilityObject');
const mcpListChangedCapabilitySchema = z.object({
  listChanged: z.boolean().optional(),
});
const mcpServerCapabilitiesSchema = z
  .object({
    experimental: z.record(z.string(), mcpCapabilityObjectSchema).optional(),
    logging: mcpCapabilityObjectSchema.optional(),
    completions: mcpCapabilityObjectSchema.optional(),
    prompts: mcpListChangedCapabilitySchema.optional(),
    resources: z
      .object({
        subscribe: z.boolean().optional(),
        listChanged: z.boolean().optional(),
      })
      .optional(),
    tools: mcpListChangedCapabilitySchema.optional(),
    tasks: z
      .looseObject({
        list: mcpCapabilityObjectSchema.optional(),
        cancel: mcpCapabilityObjectSchema.optional(),
        requests: z
          .looseObject({
            tools: z
              .looseObject({
                call: mcpCapabilityObjectSchema.optional(),
              })
              .optional(),
          })
          .optional(),
      })
      .optional(),
    extensions: z.record(z.string(), mcpCapabilityObjectSchema).optional(),
  })
  .openapi('McpServerCapabilities');

const mcpServerInfoSchema = z
  .object({
    name: z.string(),
    status: mcpConnectionStatusSchema,
    serverInfo: mcpImplementationSchema.optional(),
    capabilities: mcpServerCapabilitiesSchema.optional(),
    instructions: z.string().optional(),
    protocolVersion: z.string().optional(),
    protocolEra: z.enum(['legacy', 'modern']).optional(),
    supportedVersions: z.array(z.string()).optional(),
    toolCount: z.number().int().min(0),
    promptCount: z.number().int().min(0).optional(),
    resourceCount: z.number().int().min(0),
    supportsPushNotifications: z.boolean(),
    supportsEvents: z.boolean().optional(),
    eventSubscriptions: z
      .array(
        z.object({
          name: z.string(),
          sourceKey: z.string(),
          watchId: z.string().optional(),
          server: z.string().optional(),
          reason: z
            .enum([
              'descriptor-missing',
              'invalid-arguments',
              'unsupported-schema',
              'unsupported-delivery',
              'transport',
              'consumer',
              'unsupported-events',
            ])
            .optional(),
          delivery: z.enum(['push', 'poll']).optional(),
          status: z.enum([
            'starting',
            'active',
            'terminated',
            'paused',
            'disconnected',
            'retrying',
          ]),
          gap: z.boolean(),
        }),
      )
      .optional(),
    supportsRealtimeMedia: z.boolean(),
    supportsResourceSubscription: z.boolean(),
    skills: z
      .object({
        trust: z.enum(['trusted', 'external', 'off']),
        supported: z.boolean(),
        skills: z.array(z.string()),
        dropped: z.array(
          z.object({
            uri: z.string().optional(),
            name: z.string().optional(),
            reason: z.string(),
          }),
        ),
        truncated: z.array(z.string()),
        lastError: z.string().optional(),
        refreshedAt: z.string().datetime().optional(),
      })
      .optional()
      .openapi({
        description:
          'MCP Skills extension state. `dropped` lists skills refused by validation or caps.',
      }),
    transport: z.enum(['stdio', 'http']),
    url: z.url().optional(),
    headerNames: z.array(z.string()),
    usesInteractiveOAuth: z.boolean(),
    authorization: mcpServerAuthorizationSchema.nullable(),
    lastError: mcpServerErrorSchema.nullable(),
    nextRetryAt: z.string().datetime().nullable(),
  })
  .openapi('McpServerInfo');

const mcpServersResponseSchema = z
  .object({
    servers: z.array(mcpServerInfoSchema),
  })
  .openapi('McpServersResponse');

const mcpServerResponseSchema = z
  .object({
    server: mcpServerInfoSchema,
  })
  .openapi('McpServerResponse');

const mcpVersionNegotiationSchema = z.union([
  z.enum(['legacy', 'auto']),
  z.object({ pin: z.string().min(1) }).strict(),
]);

const eventWatchConfigSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.enum(['push', 'poll']).optional(),
  })
  .strict();

const mcpSkillsTrustSchema = z
  .enum(['trusted', 'external', 'off'])
  .openapi('McpSkillsTrust', {
    description:
      "Who vouches for the server's MCP skills: `trusted` renders them as bot-sourced data, `external` as external data, `off` (the default) ignores them. The Klex Cloud server is always trusted.",
  });

const createMcpServerBodySchema = z
  .union([
    z
      .object({
        name: z.string().min(1),
        type: z.literal('stdio').optional(),
        command: z.string(),
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        versionNegotiation: mcpVersionNegotiationSchema.optional(),
        events: z.array(eventWatchConfigSchema).max(32).optional(),
        skills: mcpSkillsTrustSchema.optional(),
      })
      .strict(),
    z
      .object({
        name: z.string().min(1),
        type: z.enum(['http', 'streamable-http']).optional(),
        url: z.url(),
        headers: z.record(z.string(), z.string()).optional(),
        versionNegotiation: mcpVersionNegotiationSchema.optional(),
        events: z.array(eventWatchConfigSchema).max(32).optional(),
        skills: mcpSkillsTrustSchema.optional(),
      })
      .strict(),
  ])
  .openapi('CreateMcpServerBody');

const updateMcpServerBodySchema = z
  .union([
    z
      .object({
        type: z.literal('stdio').optional(),
        command: z.string(),
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        versionNegotiation: mcpVersionNegotiationSchema.optional(),
        events: z.array(eventWatchConfigSchema).max(32).optional(),
        skills: mcpSkillsTrustSchema.optional(),
      })
      .strict(),
    z
      .object({
        type: z.enum(['http', 'streamable-http']).optional(),
        url: z.url().optional(),
        approvalRequired: z.literal(false).optional(),
        headerUpdates: z
          .record(z.string(), z.union([z.string(), z.null()]))
          .optional(),
        versionNegotiation: mcpVersionNegotiationSchema.optional(),
        events: z.array(eventWatchConfigSchema).max(32).optional(),
        skills: mcpSkillsTrustSchema.optional(),
      })
      .strict(),
  ])
  .openapi('UpdateMcpServerBody');

const mcpToolCallRecordSchema = z
  .object({
    id: z.string(),
    namespace: z.string(),
    toolName: z.string(),
    input: z.record(z.string(), z.any()),
    result: z.any().nullable(),
    isError: z.boolean(),
    sessionId: z.string().nullable(),
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime().nullable(),
  })
  .openapi('McpToolCallRecord');

const toolCallHistoryResponseSchema = z
  .object({
    toolCalls: z.array(mcpToolCallRecordSchema),
  })
  .openapi('ToolCallHistoryResponse');

const mcpServerNameParamSchema = z.object({
  name: z.string().min(1),
});

// The one response that carries `state` and the authorization URL: it goes to
// the caller that asked for the authorization, and nowhere else.
const mcpServerAuthorizationStartedSchema = z
  .object({
    id: z.string(),
    serverName: z.string(),
    serverUrl: z.url(),
    authorizationUrl: z.url(),
    state: z.string(),
    expiresAt: z.string().datetime(),
  })
  .openapi('McpServerAuthorizationStarted');

// Preserve issuer and error details for SDK callback validation. Other provider
// extras such as `scope` are stripped rather than rejecting the callback.
const oauthCallbackBodySchema = z
  .object({
    state: z.string().min(1),
    code: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    error_description: z.string().optional(),
    iss: z.string().optional(),
    error_uri: z.string().optional(),
  })
  .openapi('OAuthCallbackBody');

const oauthCallbackAcceptedSchema = z
  .object({
    accepted: z.literal(true),
  })
  .openapi('OAuthCallbackAccepted');

// --- Introspection ---

const introspectionChildSchema = z
  .object({
    id: z.string(),
    hasState: z.boolean(),
    hasChildren: z.boolean(),
  })
  .openapi('IntrospectionChild');

const introspectionNodeSchema = z
  .object({
    path: z.array(z.string()),
    state: z.record(z.string(), z.unknown()).nullable(),
    children: z.array(introspectionChildSchema),
  })
  .openapi('IntrospectionNode');

const introspectionPathParamsSchema = z.object({
  path: z.string().min(1).openapi({
    description:
      'Slash-separated path segments for hierarchy traversal (e.g. "sessions" or "sessions/sess-001/extensions/io.stagewise%2Fcontext-compaction"). URL-encode slashes that are part of an individual segment ID (e.g. %2F in io.stagewise%2Fcontext-compaction).',
    example: 'sessions/sess-001',
  }),
});

// --- Settings / Agent ---

const officialNameSchema = z
  .string()
  .trim()
  .min(2)
  .refine(
    (name) =>
      !name.includes('\n') &&
      !name.includes('\r') &&
      !name.includes('\u2028') &&
      !name.includes('\u2029'),
    { message: 'Official name must be a single line' },
  )
  .refine((name) => Array.from(name).length <= 128, {
    message: 'Official name must be at most 128 characters',
  });

const agentIdentityResponseSchema = z
  .object({
    officialName: officialNameSchema,
    allowAutonomousMcpServers: z.boolean(),
  })
  .openapi('AgentIdentityResponse');

const agentIdentityPatchSchema = z
  .object({
    officialName: officialNameSchema.optional(),
    allowAutonomousMcpServers: z.boolean().optional(),
  })
  .strict()
  .openapi('AgentIdentityPatch');

export const mcpSettingsSchema = z
  .object({ allowAutonomousMcpServers: z.boolean() })
  .strict()
  .openapi('McpSettings');

// --- Settings / Timezone ---

const timezoneSettingsSchema = z
  .object({
    timezone: z.string(),
  })
  .openapi('TimezoneSettings');

// --- Settings / Model Selection ---

const providerOptionsSchema = z.record(
  z.string(),
  z.record(z.string(), z.unknown()),
);

const modelSelectionEntryOapiSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    providerOptions: providerOptionsSchema.optional(),
  })
  .strict()
  .openapi('ModelSelectionEntry');

const stsModelSelectionEntryOapiSchema = modelSelectionEntryOapiSchema
  .extend({
    voiceId: z
      .string()
      .min(1)
      .refine(
        (value) => value.trim() === value,
        'Must not contain surrounding whitespace',
      )
      .optional(),
  })
  .openapi('StsModelSelectionEntry');
const instinctModelSelectionEntryOapiSchema = modelSelectionEntryOapiSchema
  .extend({
    api: z.enum(['generation', 'evaluation']).default('generation'),
    attemptTimeoutMs: z.number().int().positive().max(120_000).optional(),
  })
  .openapi('InstinctModelSelectionEntry');

const voiceModelSelectionSchema = z.object({
  sts: z.array(stsModelSelectionEntryOapiSchema),
});

const modelSelectionSchema = z
  .object({
    chat: z.array(modelSelectionEntryOapiSchema),
    compaction: z.array(modelSelectionEntryOapiSchema),
    memory: z.array(modelSelectionEntryOapiSchema),
    imageVision: z.array(modelSelectionEntryOapiSchema).default([]),
    audioListening: z.array(modelSelectionEntryOapiSchema).default([]),
    consult: z.array(modelSelectionEntryOapiSchema).default([]),
    instincts: z.array(instinctModelSelectionEntryOapiSchema).default([]),
    voice: voiceModelSelectionSchema,
  })
  .openapi('ModelSelection');

const modelSelectionPatchSchema = z
  .object({
    chat: z.array(modelSelectionEntryOapiSchema).optional(),
    compaction: z.array(modelSelectionEntryOapiSchema).optional(),
    memory: z.array(modelSelectionEntryOapiSchema).optional(),
    imageVision: z.array(modelSelectionEntryOapiSchema).optional(),
    audioListening: z.array(modelSelectionEntryOapiSchema).optional(),
    consult: z.array(modelSelectionEntryOapiSchema).optional(),
    instincts: z.array(instinctModelSelectionEntryOapiSchema).optional(),
    voice: voiceModelSelectionSchema.optional(),
  })
  .openapi('ModelSelectionPatch');

const modelSelectionWarningSchema = z
  .object({
    modelId: z.string(),
    message: z.string(),
  })
  .openapi('ModelSelectionWarning');

const modelSelectionPatchResponseSchema = modelSelectionSchema
  .extend({
    warnings: z.array(modelSelectionWarningSchema),
  })
  .openapi('ModelSelectionPatchResponse');

// --- Providers ---

const providerSettingsSchema = z.record(z.string(), z.unknown());
const providerTypeParamSchema = z.object({ type: configProviderTypeSchema });
const providerIdParamSchema = z.object({ id: z.string().min(1) });
const providerDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(PROVIDER_DISPLAY_NAME_MAX_LENGTH)
  .openapi({
    description:
      'User-chosen label for this provider instance. Surrounding whitespace is trimmed.',
  });

const providerMetadataSchema = z.object({
  displayName: z.string(),
  description: z.string(),
  logoSvg: z.string().optional(),
  documentationUrl: z.string().optional(),
  capabilities: z.object({
    modelDiscovery: z.boolean(),
    voiceDiscovery: z.boolean(),
    voicePreview: z.boolean().openapi({
      description: 'Deprecated: always false. See ProviderVoices.',
    }),
    connectivityTest: z.boolean(),
    customModels: z.boolean(),
    generation: z.boolean(),
    evaluation: z.boolean(),
    interactiveAuthorization: z.boolean(),
  }),
});

// Status only. The verification URI and user code are never part of it.
const providerAuthorizationSchema = z
  .object({
    method: z.literal('device-code'),
    status: z.enum([
      'required',
      'pending',
      'authorized',
      'expired',
      'failed',
      'revoked',
    ]),
    accountId: z.string().optional(),
    pending: z
      .object({ id: z.string(), expiresAt: z.string().datetime() })
      .optional(),
    message: z.string().optional(),
  })
  .openapi('ProviderAuthorization');

// The one response that carries the verification URI and user code: it goes
// to the caller that started the sign-in, and nowhere else.
const providerAuthorizationStartedSchema = z
  .object({
    id: z.string(),
    verificationUri: z.url(),
    userCode: z.string(),
    expiresAt: z.string().datetime(),
  })
  .openapi('ProviderAuthorizationStarted');

const providerTypeSchema = providerMetadataSchema.extend({
  type: configProviderTypeSchema,
  settingsSchema: z.record(z.string(), z.unknown()),
});

const providerTypesResponseSchema = z.object({
  providerTypes: z.array(providerTypeSchema),
});

const providerAvailabilitySchema = z.object({
  available: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
  remediation: z.string().optional(),
});

const connectivityResultSchema = z.object({
  latencyMs: z.number().nonnegative(),
  target: z.string().optional(),
});

// --- Known Models ---

const modelKindSchema = z.enum([
  'language',
  'evaluation',
  'speech-to-speech',
  'text-to-speech',
  'speech-to-text',
  'image-generation',
  'embedding',
  'reranking',
  'moderation',
  'unknown',
]);

const imageInputCapabilitySchema = z
  .object({
    mediaTypes: z
      .array(z.string().regex(/^image\/[a-z0-9][a-z0-9.+-]*$/i))
      .nonempty()
      .optional(),
    maxBytes: z.number().int().positive().optional(),
    maxWidth: z.number().int().positive().optional(),
    maxHeight: z.number().int().positive().optional(),
    maxTotalPixels: z.number().int().positive().optional(),
  })
  .strict()
  .openapi('ImageInputCapability');

const audioInputCapabilitySchema = z
  .object({
    mediaTypes: z
      .array(z.string().regex(/^audio\/[a-z0-9][a-z0-9.+-]*$/i))
      .nonempty()
      .optional(),
    maxBytes: z.number().int().positive().optional(),
    maxLengthSeconds: z.number().int().positive().optional(),
  })
  .strict()
  .openapi('AudioInputCapability');

const modelInputCapabilitiesSchema = z
  .object({
    image: imageInputCapabilitySchema.optional(),
    audio: audioInputCapabilitySchema.optional(),
  })
  .strict()
  .openapi('ModelInputCapabilities');

const modelVoiceCapabilitiesSchema = z
  .object({
    sts: z.boolean().optional(),
    tts: z.boolean().optional(),
    stt: z.boolean().optional(),
  })
  .strict()
  .openapi('ModelVoiceCapabilities');

const modelCapabilitiesSchema = z
  .object({
    input: modelInputCapabilitiesSchema.optional(),
    voice: modelVoiceCapabilitiesSchema.optional(),
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
  })
  .strict()
  .openapi('ModelCapabilities');

const knownModelSchema = z
  .object({
    modelId: z.string().min(1),
    kind: modelKindSchema.optional(),
    displayName: z.string().optional(),
    contextSize: z.number().int().positive().optional(),
    capabilities: modelCapabilitiesSchema.optional(),
  })
  .openapi('KnownModel');

const providerKnownModelsSchema = z.record(
  z.string().min(1),
  knownModelSchema.omit({ modelId: true }).strict(),
);

const providerResponseSchema = z.object({
  id: z.string(),
  type: configProviderTypeSchema,
  displayName: z.string().optional().openapi({
    description:
      'User-chosen label for this instance. Absent when none is set; `metadata.displayName` names the provider type.',
  }),
  metadata: providerMetadataSchema,
  settings: providerSettingsSchema,
  knownModels: providerKnownModelsSchema.optional().openapi({
    description:
      'Exact saved model overrides, included on credential exports without discovery or catalog enrichment.',
  }),
  operations: z.object({
    update: providerAvailabilitySchema,
    remove: providerAvailabilitySchema,
  }),
  authorization: providerAuthorizationSchema.optional(),
});

const providersQuerySchema = z.object({
  includeSecrets: z.enum(['true', 'false']).optional().openapi({
    description:
      'Explicitly include resolved provider secrets. Cloud must require organization owner/admin authorization before forwarding this flag.',
  }),
});

const providersResponseSchema = z.object({
  providers: z.array(providerResponseSchema),
  secretsIncluded: z.literal(true).optional().openapi({
    description:
      'Present only for includeSecrets=true. Absence means the response must not be used to transfer credentials, including on legacy bots.',
  }),
});

const createProviderBodySchema = z.object({
  id: z.string().min(1),
  type: configProviderTypeSchema,
  displayName: providerDisplayNameSchema.optional(),
  settings: providerSettingsSchema,
  knownModels: providerKnownModelsSchema.optional(),
});

const updateProviderBodySchema = z.object({
  settings: providerSettingsSchema.optional(),
  displayName: providerDisplayNameSchema.nullable().optional().openapi({
    description: 'Set the display name, or `null` to clear it.',
  }),
});

const canAddProviderBodySchema = z.object({
  settings: providerSettingsSchema,
});

const providerOperationSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  message: z.string().optional(),
  provider: providerResponseSchema.optional(),
});

const knownModelsResponseSchema = z
  .object({
    models: z.array(knownModelSchema),
  })
  .openapi('KnownModelsResponse');

const createKnownModelBodySchema = z
  .object({
    modelId: z.string().min(1),
    kind: modelKindSchema.optional(),
    displayName: z.string().optional(),
    contextSize: z.number().int().positive().optional(),
    capabilities: modelCapabilitiesSchema.optional(),
  })
  .refine(
    (d) =>
      d.kind !== undefined ||
      d.displayName !== undefined ||
      d.contextSize !== undefined ||
      d.capabilities !== undefined,
    {
      message:
        'At least one of kind, displayName, contextSize, or capabilities must be provided',
    },
  )
  .openapi('CreateKnownModelBody');

const updateKnownModelBodySchema = z
  .object({
    kind: modelKindSchema.optional(),
    displayName: z.string().optional(),
    contextSize: z.number().int().positive().optional(),
    capabilities: modelCapabilitiesSchema.optional(),
  })
  .openapi('UpdateKnownModelBody');

const providerModelSchema = knownModelSchema.extend({
  createdAt: z.iso.datetime().optional(),
  source: z.enum(['manual', 'discovered', 'merged']),
  provenance: z
    .array(
      z.object({
        source: z.enum([
          'discovered',
          'shared-catalog',
          'provider-family',
          'provider-exact',
          'user',
        ]),
        documentationUrl: z.string().url().optional(),
        reviewedAt: z.string().optional(),
      }),
    )
    .optional(),
});
const providerModelsResponseSchema = z.object({
  models: z.array(providerModelSchema),
});
const providerVoicesQuerySchema = z
  .object({
    modelId: z.string().min(1),
    refresh: z.enum(['true', 'false']).optional(),
  })
  .strict();
const providerVoicesResponseSchema = z
  .object({
    defaultVoiceId: z.string().optional(),
    stale: z.boolean().optional(),
    voices: z.array(
      z.object({
        voiceId: z.string(),
        displayName: z.string(),
        description: z.string().optional(),
        isPreviewAvailable: z.boolean().openapi({
          description:
            'Deprecated: always false. Klex no longer generates previews; clients play the static samples published on the Klex website.',
        }),
      }),
    ),
  })
  .openapi('ProviderVoices');

const providerModelsQuerySchema = z.object({
  refresh: z.enum(['true', 'false']).optional(),
});
const knownModelIdParamSchema = z.object({
  id: z.string().min(1),
  modelId: z.string().min(1),
});

// --- Session Observability ---

const sessionRuntimeStateSchema = z.enum([
  'working',
  'retrying',
  'success',
  'idle',
  'leased',
  'terminated',
]);

const childSessionSummarySchema: z.ZodType<ChildSessionSummary> = z
  .object({
    id: z.string(),
    name: z
      .string()
      .describe(
        'Stable role name, e.g. `memory-retrieval`, `learning-extraction`, `learning-consolidation` or `consult`',
      ),
    extensionIdentifier: z.string().optional(),
    runtimeState: sessionRuntimeStateSchema,
    get childSessions() {
      return z
        .array(childSessionSummarySchema)
        .optional()
        .describe('Live nested child sessions');
    },
  })
  .openapi('ChildSessionSummary');

// --- Skills ---

const turnSchema = z.number().int().min(0);

const skillSummarySchema = z
  .object({
    id: z
      .string()
      .describe('Qualified skill id `namespace/name`, unique across the agent'),
    namespace: z
      .string()
      .describe('Source of the skill: the namespace of its contributor'),
    name: z.string().describe('Skill name, unique within its namespace'),
    description: z
      .string()
      .describe('One-line description of when the skill applies'),
    // LEGACY(skill-registry): Cloud does not read `origin`. Removing it is a
    // breaking Admin API change; remove it with the bare-name routes.
    origin: z
      .string()
      .openapi({ deprecated: true })
      .describe(
        'Deprecated: use `namespace`. `learned` for the learning namespace, otherwise the namespace',
      ),
    createdAt: z
      .string()
      .datetime()
      .describe('When the skill was first written'),
    updatedAt: z
      .string()
      .datetime()
      .describe('When the description or body last changed'),
    lastReadAt: z
      .string()
      .datetime()
      .nullable()
      .describe('When the agent last read the skill; null if never'),
    readCount: z
      .number()
      .int()
      .min(0)
      .describe('How often the agent has read the skill'),
    createdTurn: turnSchema.describe('Agent turn the skill was created at'),
    updatedTurn: turnSchema.describe('Agent turn of the last content change'),
    lastReadTurn: turnSchema
      .nullable()
      .describe('Agent turn of the last read; null if never'),
    userEdited: z
      .boolean()
      .describe(
        'True after an admin content change, until the namespace rewrites it',
      ),
    metadata: z
      .record(z.string(), z.unknown())
      .describe('Namespace-owned metadata; read-only through this API'),
  })
  .openapi('SkillSummary');

const skillListResponseSchema = z
  .object({
    skills: z.array(skillSummarySchema),
    currentTurn: turnSchema.describe('Current agent activity clock'),
  })
  .openapi('SkillListResponse');

const skillDetailSchema = skillSummarySchema
  .extend({
    body: z.string().describe('Markdown body of the SKILL.md'),
    references: z
      .array(z.string())
      .describe('Reference file names (`references/<name>.md`), sorted'),
    // LEGACY(skill-registry): duplicates `metadata.sourceEpisodes` of learned
    // skills, and Cloud does not read it. Removing it is a breaking Admin API
    // change; remove it with the bare-name routes.
    sourceEpisodes: z
      .array(z.string())
      .openapi({ deprecated: true })
      .describe(
        'Deprecated: use `metadata`. Memory episode IDs the skill was learned from',
      ),
    currentTurn: turnSchema.describe('Current agent activity clock'),
  })
  .openapi('SkillDetail');

// LEGACY(skill-registry): bare-name routes only, as is
// `ambiguousSkillResponseSchema`.
const skillNameParamsSchema = z.object({
  name: z.string().min(1).openapi({
    description: 'Bare skill name, resolved across namespaces',
    example: 'ask-before-contract-changes',
  }),
});

const skillIdParamsSchema = z.object({
  namespace: z.string().min(1).openapi({
    description: 'Skill namespace',
    example: 'learning',
  }),
  name: z.string().min(1).openapi({
    description: 'Skill name',
    example: 'ask-before-contract-changes',
  }),
});

const skillReferenceParamsSchema = skillIdParamsSchema.extend({
  reference: z
    .string()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .regex(SKILL_NAME_PATTERN)
    .openapi({
      description:
        'Reference file name without `.md`, same slug rules as skill names',
      example: 'examples',
    }),
});

const skillReferenceSchema = z
  .object({
    id: z.string().describe('Qualified skill id'),
    reference: z.string(),
    content: z.string().describe('Markdown content'),
  })
  .openapi('SkillReference');

const putSkillReferenceBodySchema = z
  .object({
    content: z.string().trim().min(1).max(MAX_REFERENCE_LENGTH),
  })
  .openapi('PutSkillReferenceBody');

const ambiguousSkillResponseSchema = errorResponseSchema
  .extend({
    candidates: z
      .array(z.string())
      .describe('Qualified ids of all skills with this name'),
  })
  .openapi('AmbiguousSkillResponse');

const skillDescriptionInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_DESCRIPTION_LENGTH)
  .refine(
    (value) => !/[\n\r\u0085\u2028\u2029]/u.test(value),
    'Description must be a single line',
  );

const skillBodyInputSchema = z.string().trim().min(1).max(MAX_BODY_LENGTH);

export const updateSkillBodySchema = z
  .object({
    description: skillDescriptionInputSchema.optional(),
    body: skillBodyInputSchema.optional(),
  })
  .refine(
    (value) => value.description !== undefined || value.body !== undefined,
    'At least one field is required',
  )
  .openapi('UpdateSkillBody');

export const replaceTemplateSkillsBodySchema = z
  .object({
    skills: z
      .array(
        z.object({
          name: z.string().min(1).max(MAX_NAME_LENGTH).openapi({
            description: 'Skill name, unique within the request',
            example: 'review-pull-requests',
          }),
          description: skillDescriptionInputSchema.describe(
            'One-line description of when the skill applies',
          ),
          body: skillBodyInputSchema.describe('Markdown body of the SKILL.md'),
        }),
      )
      .describe(
        'Complete set of template skills. Skills missing from it are deleted',
      ),
  })
  .openapi('ReplaceTemplateSkillsBody');

export const putSkillBodySchema = z
  .object({
    description: skillDescriptionInputSchema.describe(
      'One-line description of when the skill applies',
    ),
    body: skillBodyInputSchema.describe('Markdown body of the SKILL.md'),
    references: z
      .record(
        z.string().max(MAX_NAME_LENGTH).regex(SKILL_NAME_PATTERN),
        z.string().trim().min(1).max(MAX_REFERENCE_LENGTH),
      )
      .refine(
        (value) => Object.keys(value).length <= MAX_REFERENCES_PER_SKILL,
        `A skill holds at most ${MAX_REFERENCES_PER_SKILL} references`,
      )
      .optional()
      .describe(
        'Complete set of reference files by name without `.md`. References missing from it are deleted',
      ),
    metadata: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        `Replaces the skill metadata, at most ${MAX_METADATA_BYTES} bytes as JSON. Omitted means empty`,
      ),
  })
  .openapi('PutSkillBody');

export const deleteSkillResponseSchema = z
  .object({ deleted: z.literal(true), id: z.string(), name: z.string() })
  .openapi('DeleteSkillResponse');

// --- Episode summaries ---

const episodeSummarySchema = z
  .object({
    episodeId: z
      .string()
      .describe('Opaque memory episode ID; also the pagination cursor'),
    title: z
      .string()
      .describe('Short English past-tense title of what the agent did'),
    startedAt: z
      .string()
      .datetime()
      .describe('When the episode started; the log is sorted by this'),
    endedAt: z.string().datetime().describe('When the episode ended'),
    createdAt: z.string().datetime().describe('When the title was written'),
  })
  .openapi('EpisodeSummary');

const episodeSummaryListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe('`nextCursor` from the previous page'),
  })
  .openapi('EpisodeSummaryListQuery');

const episodeSummaryListResponseSchema = z
  .object({
    summaries: z.array(episodeSummarySchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  })
  .openapi('EpisodeSummaryListResponse');

// --- Todos ---

const todoSchema = z
  .object({
    id: z.string().describe('Four-character todo ID'),
    title: z
      .string()
      .optional()
      .describe(
        "Short user-facing title in the user's language. Absent on older todos",
      ),
    description: z.string().describe('What the agent should do'),
    reminderTime: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 time of the one-shot reminder, or null. Cleared once the reminder fires',
      ),
  })
  .openapi('Todo');

const todoListResponseSchema = z
  .object({
    todos: z
      .array(todoSchema)
      .describe('Active todos in the order the agent sees them'),
  })
  .openapi('TodoListResponse');

const todoIdParamsSchema = z.object({
  id: z.string().min(1).openapi({
    description: 'Todo ID',
    example: 'k3x9',
  }),
});

const todoDescriptionInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TODO_DESCRIPTION_LENGTH)
  .describe(
    'Self-contained task: action, requester, conversation IDs, links and needed context',
  );

const todoTitleInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TODO_TITLE_LENGTH)
  .describe("Short user-facing title in the user's language");

const todoReminderTimeInputSchema = z
  .string()
  .datetime({ offset: true })
  .nullable()
  .describe(
    'Future ISO 8601 time at which the agent is reminded once. Null clears it',
  );

const createTodoBodySchema = z
  .object({
    description: todoDescriptionInputSchema,
    title: todoTitleInputSchema.optional(),
    reminderTime: todoReminderTimeInputSchema.optional(),
  })
  .openapi('CreateTodoBody');

const updateTodoBodySchema = z
  .object({
    description: todoDescriptionInputSchema.optional(),
    title: todoTitleInputSchema.optional(),
    reminderTime: todoReminderTimeInputSchema.optional(),
  })
  .refine(
    (value) =>
      value.description !== undefined ||
      value.title !== undefined ||
      value.reminderTime !== undefined,
    'At least one field is required',
  )
  .openapi('UpdateTodoBody');

const deleteTodoResponseSchema = z
  .object({ deleted: z.literal(true), id: z.string() })
  .openapi('DeleteTodoResponse');

// --- Session history ---

const sessionKindSchema = z
  .enum(['default', 'god', 'child'])
  .openapi('SessionKind');

const sessionHistoryRecordSchema = z
  .object({
    generationError: GenerationHealthErrorSchema.nullable(),
    instanceId: z.string(),
    sessionId: z.string(),
    kind: sessionKindSchema,
    name: z.string(),
    parentInstanceId: z.string().nullable(),
    extensionIdentifier: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    endedAt: z.string().nullable(),
    endReason: z.string().nullable(),
    live: z.boolean(),
    messageCount: z.number().int().min(0),
    trimmedMessageCount: z.number().int().min(0),
    byteSize: z.number().int().min(0),
  })
  .openapi('SessionHistoryRecord');

const sessionHistoryListQuerySchema = z
  .object({
    kind: sessionKindSchema.optional(),
    parentInstanceId: z.string().min(1).optional(),
    live: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).optional(),
  })
  .openapi('SessionHistoryListQuery');

const sessionHistoryListResponseSchema = z
  .object({
    sessions: z.array(sessionHistoryRecordSchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  })
  .openapi('SessionHistoryListResponse');

const sessionInstanceIdParamSchema = z.object({
  instanceId: z
    .string()
    .min(1)
    .openapi({ param: { name: 'instanceId', in: 'path' } }),
});

const sessionHistoryMessagesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.coerce.number().int().min(0).optional(),
    includeProviderMetadata: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional()
      .openapi({
        description:
          'Include opaque provider metadata (e.g. encrypted reasoning) on parts. Defaults to false.',
      }),
  })
  .openapi('SessionHistoryMessagesQuery');

const sessionHistoryMessagePartSchema = z
  .object({ type: z.string() })
  .catchall(z.unknown())
  .openapi('SessionHistoryMessagePart', {
    description:
      'AI SDK UIMessage part, e.g. `text`, `reasoning`, `tool-${name}`, `data-${name}`, `file`, `step-start`.',
  });

const sessionHistoryMessageSchema = z
  .object({
    id: z.string(),
    role: z.enum(['system', 'user', 'assistant']),
    metadata: z.unknown().optional(),
    parts: z.array(sessionHistoryMessagePartSchema),
    seq: z.number().int().min(0),
    persistedAt: z.string(),
  })
  .openapi('SessionHistoryMessage');

const sessionHistoryMessagesResponseSchema = z
  .object({
    messages: z.array(sessionHistoryMessageSchema),
    nextCursor: z.number().int().nullable(),
    hasMore: z.boolean(),
    trimmedMessageCount: z.number().int().min(0),
  })
  .openapi('SessionHistoryMessagesResponse');

// --- Usage ---

const usageSplitBySchema = z
  .enum(['none', 'model', 'provider', 'endpoint'])
  .describe('Dimension to split usage data by for grouping')
  .openapi('UsageSplitBy');

const usageGranularitySchema = z
  .enum(['event', 'hourly', 'daily', 'weekly'])
  .describe('Time granularity for usage data aggregation')
  .openapi('UsageGranularity');

const usageQuerySchema = z.object({
  splitBy: usageSplitBySchema
    .default('none')
    .describe(
      'Dimension to group results by: none, model, provider, providerType, or legacy endpoint',
    ),
  from: z
    .string()
    .datetime({ offset: false })
    .optional()
    .describe(
      'Inclusive lower bound as UTC ISO 8601 datetime (no timezone offset)',
    ),
  to: z
    .string()
    .datetime({ offset: false })
    .optional()
    .describe(
      'Exclusive upper bound as UTC ISO 8601 datetime (no timezone offset)',
    ),
  granularity: usageGranularitySchema
    .default('daily')
    .describe(
      'Time bucket granularity: event (per-call), hourly, daily, or weekly',
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(10000)
    .default(1000)
    .describe(
      'Maximum number of records to return (event granularity only; default 1000)',
    ),
});

const usageDataPointSchema = z
  .object({
    bucket: z
      .string()
      .nullable()
      .describe('Time bucket (ISO 8601). Null for event granularity.'),
    splitKey: z
      .string()
      .nullable()
      .describe(
        'Split dimension value (model ID, provider ID/type, or legacy endpoint ID). Null when splitBy=none.',
      ),
    callCount: z
      .number()
      .int()
      .describe('Number of model calls in this bucket/split'),
    api: z
      .enum(['generation', 'evaluation'])
      .nullable()
      .describe('API identity; null for historical rows or aggregations'),
    tokenUsageReported: z
      .boolean()
      .nullable()
      .describe(
        'Both token totals were reported; null for historical rows or aggregations',
      ),
    cacheUsageReported: z
      .boolean()
      .nullable()
      .describe(
        'Both cache totals were reported; null for historical rows or aggregations',
      ),
    tokenUsageUnreportedCount: z
      .number()
      .int()
      .nonnegative()
      .describe('Calls without fully reported token totals'),
    cacheUsageUnreportedCount: z
      .number()
      .int()
      .nonnegative()
      .describe('Calls without fully reported cache totals'),
    inputTokens: z
      .number()
      .int()
      .describe('Reported input-token lower bound when usage is incomplete'),
    outputTokens: z.number().int().describe('Total output (completion) tokens'),
    inputCacheWriteTokens: z
      .number()
      .int()
      .describe('Total cache-write input tokens'),
    inputCacheReadTokens: z
      .number()
      .int()
      .describe('Total cache-read input tokens'),
    ttftMs: z
      .number()
      .nullable()
      .describe(
        'Time to first token in ms (actual for event granularity, average for aggregated)',
      ),
    totalDurationMs: z
      .number()
      .nullable()
      .describe(
        'Total duration in ms (actual for event granularity, average for aggregated)',
      ),
    errorCount: z
      .number()
      .int()
      .describe('Number of calls that resulted in an error'),
    // Event-level fields (null for aggregated granularities)
    id: z
      .string()
      .nullable()
      .describe('Record ID. Null for aggregated granularities.'),
    sessionId: z
      .string()
      .nullable()
      .describe('Session UUID. Null for aggregated granularities.'),
    providerType: z
      .string()
      .nullable()
      .describe(
        'Provider type. Null for legacy rows and aggregated granularities.',
      ),
    providerId: z
      .string()
      .nullable()
      .describe('Configured provider ID. Null for aggregated granularities.'),
    endpointId: z
      .string()
      .nullable()
      .describe('Legacy endpoint ID. Null for v2 calls and aggregations.'),
    modelId: z
      .string()
      .nullable()
      .describe('Model ID. Null for aggregated granularities.'),
    source: z
      .enum(['chat', 'extension'])
      .nullable()
      .describe(
        'Call source: chat-session generation or extension-initiated. Null for aggregated granularities.',
      ),
    extensionId: z
      .string()
      .nullable()
      .describe(
        'Extension identifier. Null for aggregated granularities or non-extension calls.',
      ),
    finishReason: z
      .string()
      .nullable()
      .describe(
        'AI SDK finish reason (stop, tool-calls, error, aborted, etc.). Null for aggregated granularities.',
      ),
    errorType: z
      .string()
      .nullable()
      .describe(
        'Error type/name. Null for aggregated granularities or non-error calls.',
      ),
    startedAt: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 timestamp when the call started. Null for aggregated granularities.',
      ),
    finishedAt: z
      .string()
      .nullable()
      .describe(
        'ISO 8601 timestamp when the call finished. Null for aggregated granularities.',
      ),
  })
  .openapi('UsageDataPoint');

const usageResponseSchema = z
  .object({
    dataPoints: z
      .array(usageDataPointSchema)
      .describe('Usage data points matching the query'),
  })
  .openapi('UsageResponse');

// --- Cloud ---

const cloudStatusResponseSchema = z
  .object({
    cloudEnabled: z.boolean(),
    enrolled: z.boolean(),
    clientId: z.string().nullable(),
    enrolledAt: z.string().nullable(),
    cloudBaseUrl: z.string(),
    tunnelState: z
      .enum(['disconnected', 'connecting', 'connected', 'error'])
      .describe('Tunnel connection state to Klex Cloud'),
  })
  .openapi('CloudStatusResponse');

const cloudEnrollBodySchema = z
  .object({
    enrollmentCode: z.string().min(1),
  })
  .openapi('CloudEnrollBody');

const cloudEnrollResponseSchema = z
  .object({
    clientId: z.string(),
    enrolledAt: z.string(),
  })
  .openapi('CloudEnrollResponse');

export {
  agentIdentityPatchSchema,
  agentIdentityResponseSchema,
  ambiguousSkillResponseSchema,
  audioInputCapabilitySchema,
  canAddProviderBodySchema,
  cloudEnrollBodySchema,
  cloudEnrollResponseSchema,
  cloudStatusResponseSchema,
  connectivityResultSchema,
  createKnownModelBodySchema,
  createMcpServerBodySchema,
  createProviderBodySchema,
  createTodoBodySchema,
  deleteTodoResponseSchema,
  episodeSummaryListQuerySchema,
  episodeSummaryListResponseSchema,
  episodeSummarySchema,
  errorResponseSchema,
  healthResponseSchema,
  imageInputCapabilitySchema,
  introspectionChildSchema,
  introspectionNodeSchema,
  introspectionPathParamsSchema,
  knownModelIdParamSchema,
  knownModelSchema,
  knownModelsResponseSchema,
  mcpServerAuthorizationSchema,
  mcpServerAuthorizationStartedSchema,
  mcpServerErrorSchema,
  mcpServerNameParamSchema,
  mcpServerResponseSchema,
  mcpServersResponseSchema,
  modelCapabilitiesSchema,
  modelInputCapabilitiesSchema,
  modelSelectionPatchResponseSchema,
  modelSelectionPatchSchema,
  modelSelectionSchema,
  modelSelectionWarningSchema,
  oauthCallbackAcceptedSchema,
  oauthCallbackBodySchema,
  providerAuthorizationSchema,
  providerAuthorizationStartedSchema,
  providerIdParamSchema,
  providerModelsQuerySchema,
  providerModelsResponseSchema,
  providerOperationSchema,
  providerResponseSchema,
  providersQuerySchema,
  providersResponseSchema,
  providerTypeParamSchema,
  providerTypesResponseSchema,
  providerVoicesQuerySchema,
  providerVoicesResponseSchema,
  putSkillReferenceBodySchema,
  sessionHistoryListQuerySchema,
  sessionHistoryListResponseSchema,
  sessionHistoryMessageSchema,
  sessionHistoryMessagesQuerySchema,
  sessionHistoryMessagesResponseSchema,
  sessionHistoryRecordSchema,
  sessionInstanceIdParamSchema,
  sessionKindSchema,
  skillDetailSchema,
  skillIdParamsSchema,
  skillListResponseSchema,
  skillNameParamsSchema,
  skillReferenceParamsSchema,
  skillReferenceSchema,
  skillSummarySchema,
  timezoneSettingsSchema,
  todoIdParamsSchema,
  todoListResponseSchema,
  todoSchema,
  toolCallHistoryResponseSchema,
  updateKnownModelBodySchema,
  updateMcpServerBodySchema,
  updateProviderBodySchema,
  updateTodoBodySchema,
  usageDataPointSchema,
  usageGranularitySchema,
  usageQuerySchema,
  usageResponseSchema,
  usageSplitBySchema,
};

export const aiDisclosureSettingsSchema = z
  .object({ aiDisclosure: z.boolean() })
  .openapi('AiDisclosureSettings');
