import z from 'zod';
import { type $ZodType, toJSONSchema } from 'zod/v4/core';

const providerInstanceIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.trim() === value,
    'Must not contain surrounding whitespace',
  );
const PROVIDER_DISPLAY_NAME_MAX_LENGTH = 128;
const providerDisplayNameSchema = z
  .string()
  .min(1)
  .max(PROVIDER_DISPLAY_NAME_MAX_LENGTH)
  .refine(
    (value) => value.trim() === value,
    'Must not contain surrounding whitespace',
  );
const nativeModelIdSchema = z.string().min(1);
const modelIdSchema = nativeModelIdSchema;

const providerTypeSchema = z.enum([
  'klex-cloud',
  'langdock',
  'openai',
  'anthropic',
  'google-gemini',
  'google-vertex',
  'amazon-bedrock',
  'azure-openai',
  'openrouter',
  'moonshot',
  'alibaba-qwen',
  'deepseek',
  'zai',
  'minimax',
  'xiaomi-mimo',
  'mistral',
  'xai',
  'glm-coding-plan',
  'minimax-coding-plan',
  'opencode-go',
  'opencode-zen',
  'chatgpt-codex-subscription',
  'chat-completions',
  'responses',
  'anthropic-messages',
  'google-generative',
  'ollama',
  'typesafe-ai',
  'vercel-ai-gateway',
]);
type ProviderType = z.infer<typeof providerTypeSchema>;

const modelSelectionEntrySchema = z
  .object({
    providerId: providerInstanceIdSchema,
    modelId: nativeModelIdSchema,
    providerOptions: z
      .record(z.string(), z.record(z.string(), z.unknown()))
      .optional(),
  })
  .strict();

const stsModelSelectionEntrySchema = modelSelectionEntrySchema.extend({
  voiceId: z
    .string()
    .min(1)
    .refine(
      (value) => value.trim() === value,
      'Must not contain surrounding whitespace',
    )
    .optional(),
});
type StsModelSelectionEntry = z.infer<typeof stsModelSelectionEntrySchema>;
const instinctModelSelectionEntrySchema = modelSelectionEntrySchema.extend({
  api: z.enum(['generation', 'evaluation']).default('generation'),
  attemptTimeoutMs: z.number().int().positive().max(120_000).optional(),
});
type InstinctModelSelectionEntry = z.infer<
  typeof instinctModelSelectionEntrySchema
>;
type ModelSelectionEntry = z.infer<typeof modelSelectionEntrySchema>;
type ModelId = string;

// Model definition: optional per-model metadata inside a provider

const imageInputCapabilitySchema = z
  .object({
    mediaTypes: z
      .array(z.string().regex(/^image\/[a-z0-9][a-z0-9.+-]*$/i))
      .nonempty()
      .optional(),
    maxBytes: z.number().int().positive().optional(),
    /** Max image width in pixels. undefined = no limit. Default: 2048. */
    maxWidth: z.number().int().positive().optional(),
    /** Max image height in pixels. undefined = no limit. Default: 2048. */
    maxHeight: z.number().int().positive().optional(),
    /** Max total pixel count (width × height). undefined = no limit. */
    maxTotalPixels: z.number().int().positive().optional(),
  })
  .strict();

const audioInputCapabilitySchema = z
  .object({
    mediaTypes: z
      .array(z.string().regex(/^audio\/[a-z0-9][a-z0-9.+-]*$/i))
      .nonempty()
      .optional(),
    maxBytes: z.number().int().positive().optional(),
    maxLengthSeconds: z.number().int().positive().optional(),
  })
  .strict();

const modelKindSchema = z.enum([
  'language',
  'speech-to-speech',
  'text-to-speech',
  'speech-to-text',
  'image-generation',
  'embedding',
  'reranking',
  'moderation',
  'unknown',
  'evaluation',
]);

const modelInputCapabilitiesSchema = z
  .object({
    image: imageInputCapabilitySchema.optional(),
    audio: audioInputCapabilitySchema.optional(),
  })
  .strict();

const modelVoiceCapabilitiesSchema = z
  .object({
    /** Supports native persistent speech-to-speech conversation. */
    sts: z.boolean().optional(),
    /** Supports synthesizing spoken audio from text. */
    tts: z.boolean().optional(),
    /** Supports transcribing spoken audio to text. */
    stt: z.boolean().optional(),
  })
  .strict();

const modelCapabilitiesSchema = z
  .object({
    input: modelInputCapabilitiesSchema.optional(),
    voice: modelVoiceCapabilitiesSchema.optional(),
    tools: z.boolean().optional(),
    reasoning: z.boolean().optional(),
  })
  .strict();

const modelDefinitionSchema = z
  .object({
    kind: modelKindSchema.optional(),
    displayName: z.string().optional(),
    contextSize: z.number().int().positive().optional(),
    capabilities: modelCapabilitiesSchema.optional(),
  })
  .strict();

type ModelKind = z.infer<typeof modelKindSchema>;
type ModelInputCapabilities = z.infer<typeof modelInputCapabilitiesSchema>;
type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;
type ModelVoiceCapabilities = z.infer<typeof modelVoiceCapabilitiesSchema>;
type ModelDefinition = z.infer<typeof modelDefinitionSchema>;

const environmentPlaceholderPattern = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const environmentAwareUrlSchema = z.string().refine((value) => {
  if (environmentPlaceholderPattern.test(value)) return true;
  try {
    new URL(value.replace(/\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g, 'value'));
    return true;
  } catch {
    return false;
  }
}, 'Invalid URL');
/**
 * A URL without environment references. Used where the value scopes a stored
 * credential: an environment change across restarts must not silently send
 * the credential to a different endpoint.
 */
const literalUrlSchema = z
  .string()
  .refine((value) => !value.includes('${env:'), {
    message: 'Environment references are not allowed here',
  })
  .refine((value) => URL.canParse(value), 'Invalid URL');
const environmentPlaceholderSchema = z
  .string()
  .regex(environmentPlaceholderPattern);
const jsonCredentialSchema = z.string().refine((value) => {
  if (environmentPlaceholderSchema.safeParse(value).success) return true;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed);
  } catch {
    return false;
  }
}, 'Must be a JSON object or environment reference');

const apiKeySettingsSchema = z.object({ apiKey: z.string().min(1) }).strict();
const openAiSettingsSchema = apiKeySettingsSchema
  .extend({
    baseUrl: environmentAwareUrlSchema.optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
const openRouterSettingsSchema = apiKeySettingsSchema
  .extend({
    httpReferer: environmentAwareUrlSchema.optional().meta({ readOnly: true }),
    appName: z.string().min(1).optional().meta({ readOnly: true }),
  })
  .strict();
const compatibleEndpointSettingsSchema = z
  .object({
    baseUrl: environmentAwareUrlSchema,
    apiKey: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    testModelId: z.string().min(1).optional(),
  })
  .strict();
const ollamaSettingsSchema = z
  .object({
    baseUrl: environmentAwareUrlSchema.default('http://127.0.0.1:11434/v1'),
  })
  .strict();
const azureOpenAiSettingsSchema = z
  .object({
    apiKey: z.string().min(1),
    resourceName: z.string().min(1).optional(),
    baseUrl: environmentAwareUrlSchema.optional(),
    testModelId: z.string().min(1).optional(),
    apiVersion: z.string().min(1).optional(),
    useDeploymentBasedUrls: z.boolean().default(false),
  })
  .strict()
  .refine((settings) => settings.resourceName || settings.baseUrl, {
    message: 'Either resourceName or baseUrl is required',
  })
  .refine(
    (settings) =>
      !settings.useDeploymentBasedUrls ||
      (typeof settings.apiVersion === 'string' &&
        /^\d{4}-\d{2}-\d{2}(?:-preview)?$/.test(settings.apiVersion)),
    {
      message:
        'Deployment-based URLs require an explicit date-based API version',
      path: ['apiVersion'],
    },
  );
const bedrockCommonSettings = {
  region: z.string().min(1).default('us-east-1'),
  testModelId: z.string().min(1).optional(),
};
const amazonBedrockSettingsSchema = z.discriminatedUnion('authMode', [
  z
    .object({ ...bedrockCommonSettings, authMode: z.literal('default-chain') })
    .strict(),
  z
    .object({
      ...bedrockCommonSettings,
      authMode: z.literal('access-keys'),
      accessKeyId: z.string().min(1),
      secretAccessKey: z.string().min(1),
      sessionToken: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      ...bedrockCommonSettings,
      authMode: z.literal('api-key'),
      apiKey: z.string().min(1),
    })
    .strict(),
]);
const vertexCommonSettings = {
  project: z.string().min(1).optional(),
  location: z.string().min(1).default('us-central1'),
  testModelId: z.string().min(1).optional(),
};
const googleVertexSettingsSchema = z.discriminatedUnion('authMode', [
  z.object({ ...vertexCommonSettings, authMode: z.literal('adc') }).strict(),
  z
    .object({
      ...vertexCommonSettings,
      authMode: z.literal('service-account'),
      googleCredentials: jsonCredentialSchema,
    })
    .strict(),
  z
    .object({
      ...vertexCommonSettings,
      authMode: z.literal('api-key'),
      apiKey: z.string().min(1),
    })
    .strict(),
]);
const codexSubscriptionSettingsSchema = z.union([
  z
    .object({
      authMode: z.literal('local-cli').optional(),
      codexExecutable: z.string().min(1).default('codex'),
      authFile: z.string().min(1).optional(),
      baseUrl: environmentAwareUrlSchema.optional(),
      testModelId: z.string().min(1).optional().meta({ readOnly: true }),
    })
    .strict(),
  z
    .object({
      authMode: z.literal('managed'),
      baseUrl: literalUrlSchema.optional(),
      testModelId: z.string().min(1).optional().meta({ readOnly: true }),
    })
    .strict(),
]);

const vercelAiGatewaySettingsSchema = openAiSettingsSchema.extend({
  teamIdOrSlug: z.string().min(1).optional(),
});

const KLEX_CLOUD_PROTOCOLS = [
  'responses',
  'chat-completions',
  'anthropic-messages',
  // Realtime voice (gpt-live-*) over the gateway's live session endpoint.
  'openai-live',
  // Google's native Generative Language API, for models served only there.
  'google-generative',
] as const;
type KlexCloudProtocol = (typeof KLEX_CLOUD_PROTOCOLS)[number];
const klexCloudSettingsSchema = z
  .object({
    baseUrl: literalUrlSchema,
    apiKey: z.string().min(1),
    protocols: z
      .record(nativeModelIdSchema, z.enum(KLEX_CLOUD_PROTOCOLS))
      .optional(),
    catalogType: z.string().min(1).max(64).optional().meta({
      readOnly: true,
      description:
        'Provider type whose model catalog and effort profiles apply to these models, such as google-gemini.',
    }),
    realtimeBaseUrl: literalUrlSchema
      .refine(
        (value) =>
          !URL.canParse(value) ||
          ['https:', 'wss:', 'http:', 'ws:'].includes(new URL(value).protocol),
        'Must be an http(s) or ws(s) URL',
      )
      .optional()
      .meta({
        readOnly: true,
        description:
          'Realtime voice API root such as https://gateway.example/v1; defaults to baseUrl. Realtime paths are appended.',
      }),
  })
  .strict();

const providerSettingsSchemas = {
  'klex-cloud': klexCloudSettingsSchema,
  langdock: openAiSettingsSchema.extend({
    region: z.enum(['eu', 'us']).default('eu'),
  }),
  'vercel-ai-gateway': vercelAiGatewaySettingsSchema,
  'typesafe-ai': openAiSettingsSchema,
  openai: openAiSettingsSchema,
  anthropic: apiKeySettingsSchema,
  'google-gemini': apiKeySettingsSchema,
  'google-vertex': googleVertexSettingsSchema,
  'amazon-bedrock': amazonBedrockSettingsSchema,
  'azure-openai': azureOpenAiSettingsSchema,
  openrouter: openRouterSettingsSchema,
  moonshot: apiKeySettingsSchema,
  'alibaba-qwen': apiKeySettingsSchema,
  deepseek: apiKeySettingsSchema,
  zai: apiKeySettingsSchema,
  minimax: apiKeySettingsSchema,
  'xiaomi-mimo': apiKeySettingsSchema,
  mistral: apiKeySettingsSchema,
  xai: apiKeySettingsSchema,
  'glm-coding-plan': apiKeySettingsSchema,
  'minimax-coding-plan': apiKeySettingsSchema,
  'opencode-go': apiKeySettingsSchema,
  'opencode-zen': apiKeySettingsSchema,
  'chatgpt-codex-subscription': codexSubscriptionSettingsSchema,
  'chat-completions': compatibleEndpointSettingsSchema,
  responses: compatibleEndpointSettingsSchema,
  'anthropic-messages': compatibleEndpointSettingsSchema,
  'google-generative': compatibleEndpointSettingsSchema,
  ollama: ollamaSettingsSchema,
} satisfies Record<ProviderType, z.ZodType<Record<string, unknown>>>;

const providerSecretSettings = {
  'klex-cloud': ['apiKey'],
  langdock: ['apiKey'],
  'vercel-ai-gateway': ['apiKey'],
  'typesafe-ai': ['apiKey'],
  openai: ['apiKey'],
  anthropic: ['apiKey'],
  'google-gemini': ['apiKey'],
  'google-vertex': ['googleCredentials', 'apiKey'],
  'amazon-bedrock': ['secretAccessKey', 'sessionToken', 'apiKey'],
  'azure-openai': ['apiKey'],
  openrouter: ['apiKey'],
  moonshot: ['apiKey'],
  'alibaba-qwen': ['apiKey'],
  deepseek: ['apiKey'],
  zai: ['apiKey'],
  minimax: ['apiKey'],
  'xiaomi-mimo': ['apiKey'],
  mistral: ['apiKey'],
  xai: ['apiKey'],
  'glm-coding-plan': ['apiKey'],
  'minimax-coding-plan': ['apiKey'],
  'opencode-go': ['apiKey'],
  'opencode-zen': ['apiKey'],
  'chatgpt-codex-subscription': [],
  'chat-completions': ['apiKey'],
  responses: ['apiKey'],
  'anthropic-messages': ['apiKey'],
  'google-generative': ['apiKey'],
  ollama: [],
} satisfies Record<ProviderType, readonly string[]>;

function parseProviderSettings(
  type: ProviderType,
  input: unknown,
): Record<string, unknown> {
  return providerSettingsSchemas[type].parse(input);
}

/**
 * Setting keys the given auth mode accepts, or undefined when the provider has
 * no auth-mode variants. Lets a mode switch drop settings of the previous mode,
 * including schema defaults the user never set.
 */
function providerSettingKeysForAuthMode(
  type: ProviderType,
  authMode: unknown,
): ReadonlySet<string> | undefined {
  const schema: z.ZodType = providerSettingsSchemas[type];
  if (!(schema instanceof z.ZodUnion)) return undefined;
  for (const option of schema.options) {
    if (!(option instanceof z.ZodObject)) continue;
    const discriminator: unknown = option.shape.authMode;
    if (
      discriminator instanceof z.ZodType &&
      discriminator.safeParse(authMode).success
    )
      return new Set(Object.keys(option.shape));
  }
  return undefined;
}

function isProviderSecretSetting(type: ProviderType, key: string): boolean {
  return (
    key === 'headers' ||
    providerSecretSettings[type].some((item) => item === key)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function annotateSecretProperties(
  type: ProviderType,
  schema: Record<string, unknown>,
): void {
  if (isRecord(schema.properties)) {
    for (const [key, property] of Object.entries(schema.properties)) {
      if (isProviderSecretSetting(type, key) && isRecord(property)) {
        property.writeOnly = true;
        property.format = 'password';
      }
    }
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const alternatives = schema[keyword];
    if (!Array.isArray(alternatives)) continue;
    for (const alternative of alternatives) {
      if (isRecord(alternative)) annotateSecretProperties(type, alternative);
    }
  }
}

function getProviderSettingsJsonSchema(
  type: ProviderType,
): Record<string, unknown> {
  const schema = structuredClone(
    toJSONSchema(providerSettingsSchemas[type] as $ZodType, {
      unrepresentable: 'any',
    }),
  ) as Record<string, unknown>;
  annotateSecretProperties(type, schema);
  return schema;
}

const providerConfigSchema = z
  .object({
    type: providerTypeSchema,
    displayName: providerDisplayNameSchema.optional(),
    settings: z.record(z.string(), z.unknown()).default({}),
    knownModels: z.record(z.string().min(1), modelDefinitionSchema).optional(),
  })
  .strict()
  .transform((provider) => ({
    ...provider,
    settings: parseProviderSettings(provider.type, provider.settings),
  }));

type ProviderConfig = z.infer<typeof providerConfigSchema>;

const voiceModelSelectionSchema = z
  .object({ sts: z.array(stsModelSelectionEntrySchema).default([]) })
  .strict();

export const MODEL_PURPOSES = [
  'chat',
  'compaction',
  'memory',
  'imageVision',
  'audioListening',
  'consult',
  'instincts',
] as const;

const modelSelectionSchema = z
  .object({
    chat: z.array(modelSelectionEntrySchema).default([]),
    compaction: z.array(modelSelectionEntrySchema).default([]),
    memory: z.array(modelSelectionEntrySchema).default([]),
    imageVision: z.array(modelSelectionEntrySchema).default([]),
    audioListening: z.array(modelSelectionEntrySchema).default([]),
    consult: z.array(modelSelectionEntrySchema).default([]),
    voice: voiceModelSelectionSchema.default({ sts: [] }),
    instincts: z.array(instinctModelSelectionEntrySchema).default([]),
  })
  .strict();

type ModelSelection = z.infer<typeof modelSelectionSchema>;
type InstinctConfig = z.infer<typeof instinctConfigSchema>;
type ModelPurpose = (typeof MODEL_PURPOSES)[number];
type VoiceModelPurpose = keyof ModelSelection['voice'];

// MCP server config (standard mcp.json shape)

const mcpVersionNegotiationSchema = z.union([
  z.enum(['legacy', 'auto']),
  z.object({ pin: z.string().min(1) }).strict(),
]);

type McpVersionNegotiation = z.infer<typeof mcpVersionNegotiationSchema>;

/**
 * One `io.modelcontextprotocol/events` subscription (SEP-3415). Selected by the
 * operator, never by the server. `delivery` forces a mode; absent means push,
 * then poll.
 */
const mcpEventSubscriptionSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.enum(['push', 'poll']).optional(),
  })
  .strict();

type McpEventSubscription = z.infer<typeof mcpEventSubscriptionSchema>;

/**
 * Who vouches for a server's MCP skills (SEP-2640). `trusted` renders them as
 * bot-sourced data, `external` as external data, `off` ignores them. Absent
 * means `off`. The Klex Cloud server is always `trusted`.
 */
const mcpSkillsTrustSchema = z.enum(['trusted', 'external', 'off']);

type McpSkillsTrust = z.infer<typeof mcpSkillsTrustSchema>;

/** Caps that keep a misbehaving server from bloating the harness or context. */
const mcpSkillLimitsSchema = z
  .object({
    /** Skills kept per trusted server; trusted servers skip the external caps. */
    trustedPerServer: z.number().int().nonnegative().max(10_000).default(100),
    externalPerServer: z.number().int().nonnegative().max(10_000).default(10),
    /** Across all external servers, filled in server config order, then name. */
    externalTotal: z.number().int().nonnegative().max(10_000).default(25),
    nameLength: z.number().int().positive().max(64).default(64),
    /** Longer descriptions are truncated, not dropped. */
    descriptionLength: z.number().int().positive().max(8_192).default(1_024),
    /** `SKILL.md` bytes per load. */
    bodyBytes: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024)
      .default(64 * 1024),
    /** Bytes of all files of one skill, by its manifest. */
    skillBytes: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024)
      .default(1024 * 1024),
  })
  .strict();

type McpSkillLimits = z.infer<typeof mcpSkillLimitsSchema>;

const stdioServerConfigSchema = z
  .object({
    type: z.literal('stdio').optional(),
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    versionNegotiation: mcpVersionNegotiationSchema.optional(),
    events: z.array(mcpEventSubscriptionSchema).optional(),
    skills: mcpSkillsTrustSchema.optional(),
  })
  .strict();

type StdioServerConfig = z.infer<typeof stdioServerConfigSchema>;

const httpServerConfigSchema = z
  .object({
    type: z.enum(['http', 'streamable-http']).optional(),
    url: z.url(),
    approvalRequired: z.boolean().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    versionNegotiation: mcpVersionNegotiationSchema.optional(),
    events: z.array(mcpEventSubscriptionSchema).optional(),
    skills: mcpSkillsTrustSchema.optional(),
  })
  .strict();

type HttpServerConfig = z.infer<typeof httpServerConfigSchema>;

const mcpServerConfigSchema = z.union([
  stdioServerConfigSchema,
  httpServerConfigSchema,
]);

type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

const timezoneSchema = z
  .string()
  .trim()
  .refine(
    (timezone) => {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: timezone });
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Timezone must be a valid IANA identifier' },
  );

/**
 * Tunables of the step instinct phase (shared classification and
 * extension reactions before model generation). All fields have defaults.
 */
const instinctConfigSchema = z
  .object({
    /** Kill switch. When false, steps never run instinct. */
    enabled: z.boolean().default(true),
    /** Shared deadline for classification plus all reactions. */
    timeoutMs: z.number().int().positive().max(120_000).default(12_000),
    /** Total classifier deadline across all fallback attempts (bounded by `timeoutMs`). */
    classifierTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(120_000)
      .default(10_000),
    /** Character budget for the last five messages together. */
    historyCharacterCap: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(16_000),
    /** Maximum rendered length of one message. */
    messageCharacterCap: z
      .number()
      .int()
      .positive()
      .max(100_000)
      .default(2_000),
    /** Maximum length of one extension's `context`. */
    contextCharacterCap: z
      .number()
      .int()
      .positive()
      .max(100_000)
      .default(2_000),
    // Schema-11 fields stay last so migrated files keep their key order.
    /**
     * Per-model timer, restarted for every fallback attempt. An entry's own
     * `attemptTimeoutMs` takes precedence.
     */
    attemptTimeoutMs: z.number().int().positive().max(120_000).default(5_000),
    /**
     * Idle time after which classification starts with the first model
     * again instead of the last model that succeeded.
     */
    fallbackResetIdleMs: z
      .number()
      .int()
      .positive()
      .max(86_400_000)
      .default(600_000),
  })
  .strict();

const MAX_TIMER_MS = 2_147_483_647;

/** Episode rotation limits of the memory extension. */
const episodeRotationConfigSchema = z
  .object({
    maxCharacters: z.number().int().positive().default(50_000),
    maxDurationMs: z
      .number()
      .int()
      .positive()
      .max(MAX_TIMER_MS)
      .default(3_600_000),
    idleTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(MAX_TIMER_MS)
      .default(600_000),
  })
  .strict();

const memoryExtensionConfigSchema = z
  .object({ episodes: episodeRotationConfigSchema.prefault({}) })
  .strict();

/**
 * Minimum accepted session-history size cap (16 MiB). Smaller caps would
 * evict the live transcript almost immediately.
 */
export const MIN_SESSION_HISTORY_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Optional session-history overrides. Intentionally has no default so the
 * key is never written to `config.json` unless a user sets it.
 */
const sessionHistoryConfigSchema = z
  .object({
    maxBytes: z.number().int().min(MIN_SESSION_HISTORY_MAX_BYTES).optional(),
  })
  .strict();

/** Extension behavior settings, keyed by extension. */
const extensionsConfigSchema = z
  .object({ memory: memoryExtensionConfigSchema.prefault({}) })
  .strict();

const effortConfigSchema = z
  .object({
    mode: z.enum(['off', 'shadow', 'automatic']).default('off'),
    floor: z.enum(['low', 'medium', 'high']).default('low'),
    ceiling: z.enum(['low', 'medium', 'high']).default('high'),
  })
  .strict()
  .refine(
    (value) =>
      ['low', 'medium', 'high'].indexOf(value.floor) <=
      ['low', 'medium', 'high'].indexOf(value.ceiling),
    'Effort floor must not exceed ceiling',
  );

/** Live application config, persisted schema version 20. */
const klexConfigSchema = z.object({
  allowAutonomousMcpServers: z.boolean().default(true),
  /** Keeps platform-admin diagnostics reads off; Klex Cloud cannot override it. */
  disableDiagnosticsAccess: z.boolean().default(false),
  /** Enables AI disclosure for external content and direct identity questions. */
  aiDisclosure: z.boolean().default(false),
  configVersion: z.literal(2).default(2),
  officialName: z
    .string()
    .trim()
    .min(2)
    .transform((name) => Array.from(name).slice(0, 128).join(''))
    .default('Agent'),
  providers: z
    .record(providerInstanceIdSchema, providerConfigSchema)
    .default({}),
  modelSelection: modelSelectionSchema.prefault({}),
  mcpServers: z.record(z.string(), mcpServerConfigSchema).default({}),
  /** Absent means the defaults; see {@link resolveMcpSkillLimits}. */
  mcpSkillLimits: mcpSkillLimitsSchema.optional(),
  timezone: timezoneSchema.default('UTC'),
  // `.prefault` (not `.default`) so nested defaults are applied.
  extensions: extensionsConfigSchema.prefault({}),
  sessionHistory: sessionHistoryConfigSchema.optional(),
  instinct: instinctConfigSchema.prefault({}),
  effort: effortConfigSchema.optional(),
  /**
   * Window, in tokens, assumed for a model no source reports one for.
   * Absent means 200,000; a known window always wins.
   */
  defaultContextSize: z.number().int().min(16_384).max(10_000_000).optional(),
});

type KlexConfig = z.infer<typeof klexConfigSchema>;
type SessionHistoryConfig = z.infer<typeof sessionHistoryConfigSchema>;
type EpisodeRotationConfig = z.infer<typeof episodeRotationConfigSchema>;

function parseKlexConfig(input: unknown): KlexConfig {
  return klexConfigSchema.parse(input);
}

function resolveMcpSkillLimits(
  limits: Partial<McpSkillLimits> | undefined,
): McpSkillLimits {
  return mcpSkillLimitsSchema.parse(limits ?? {});
}

export type {
  EpisodeRotationConfig,
  HttpServerConfig,
  InstinctConfig,
  InstinctModelSelectionEntry,
  KlexCloudProtocol,
  KlexConfig,
  McpEventSubscription,
  McpServerConfig,
  McpSkillLimits,
  McpSkillsTrust,
  McpVersionNegotiation,
  ModelCapabilities,
  ModelDefinition,
  ModelId,
  ModelInputCapabilities,
  ModelKind,
  ModelPurpose,
  ModelSelection,
  ModelSelectionEntry,
  ModelVoiceCapabilities,
  ProviderConfig,
  ProviderType,
  SessionHistoryConfig,
  StdioServerConfig,
  StsModelSelectionEntry,
  VoiceModelPurpose,
};
export {
  getProviderSettingsJsonSchema,
  instinctModelSelectionEntrySchema,
  isProviderSecretSetting,
  KLEX_CLOUD_PROTOCOLS,
  klexConfigSchema,
  mcpServerConfigSchema,
  mcpSkillLimitsSchema,
  mcpSkillsTrustSchema,
  modelCapabilitiesSchema,
  modelIdSchema,
  modelKindSchema,
  modelSelectionSchema,
  PROVIDER_DISPLAY_NAME_MAX_LENGTH,
  parseKlexConfig,
  parseProviderSettings,
  providerConfigSchema,
  providerDisplayNameSchema,
  providerInstanceIdSchema,
  providerSettingKeysForAuthMode,
  providerTypeSchema,
  resolveMcpSkillLimits,
  stsModelSelectionEntrySchema,
  timezoneSchema,
};
