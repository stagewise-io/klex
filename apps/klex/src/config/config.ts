import { join } from 'node:path';

import { ZodError } from 'zod';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import {
  type LocalDataMetadata,
  readCurrentJsonStore,
  writeJsonStoreDocument,
} from '@/local-data';
import { KLEX_VERSION } from '@/release';

import {
  KLEX_CLOUD_PROTOCOLS,
  type KlexCloudProtocol,
  type KlexConfig,
  type McpServerConfig,
  type ModelCapabilities,
  type ModelInputCapabilities,
  type ModelKind,
  type ModelPurpose,
  type ModelSelection,
  type ModelSelectionEntry,
  type ProviderConfig,
  parseKlexConfig,
} from './schema';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

export const DEFAULT_CONTEXT_SIZE = 200_000;
export const CONFIG_FILE_NAME = 'config.json';

/**
 * Where a model's window came from. `default` means nothing reported it and
 * the window is a guess.
 */
export type ContextSizeSource =
  | 'user'
  | 'served'
  | 'discovered'
  | 'saved'
  | 'catalog'
  | 'default';

export interface ResolvedModelConfig {
  providerId: string;
  providerType: string;
  modelId: string;
  kind?: ModelKind;
  settings: Readonly<Record<string, unknown>>;
  contextSize: number;
  contextSizeSource: ContextSizeSource;
  /** The model's own maximum window, when the provider reports it. */
  maxContextSize?: number;
  /** The provider's advice for giving the model a bigger window. */
  contextSizeRemediation?: string;
  /** The provider cuts a prompt longer than its window without an error. */
  silentlyTruncatesInput?: boolean;
  displayName?: string;
  capabilities: ModelCapabilities;
  inputCapabilities: ModelInputCapabilities;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface ResolvedOpenAIRealtimeConfig {
  voiceId?: string;
  modelId: string;
  apiKey: string;
  websocketUrl: string;
}

export const GEMINI_LIVE_THINKING_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
] as const;

export type GeminiLiveThinkingLevel =
  (typeof GEMINI_LIVE_THINKING_LEVELS)[number];

export interface ResolvedGeminiLiveConfig {
  voiceId?: string;
  modelId: string;
  apiKey: string;
  websocketUrl: string;
  /**
   * Handshake headers: gateway auth, or the Google key on Live Interactions.
   * BidiGenerateContent carries the Google key in the URL.
   */
  headers?: Readonly<Record<string, string>>;
  /** From `providerOptions.google.live.thinkingLevel`; the session applies model limits. */
  thinkingLevel?: GeminiLiveThinkingLevel;
  /** Wire API; BidiGenerateContent when omitted. */
  api?: GeminiLiveApi;
}

export type GeminiLiveApi = 'bidi-generate-content' | 'live-interactions';

export const GPT_LIVE_SPEECH_EAGERNESS = ['low', 'medium', 'high'] as const;

export type GPTLiveSpeechEagerness = (typeof GPT_LIVE_SPEECH_EAGERNESS)[number];

export interface ResolvedOpenAILiveConfig {
  voiceId?: string;
  modelId: string;
  apiKey: string;
  baseUrl: string;
  /** From `providerOptions.openai.live.speechEagerness`; startup only. */
  speechEagerness?: GPTLiveSpeechEagerness;
  /**
   * `false` from `providerOptions.openai.live.video` keeps video-capable
   * models on the audio-only WebSocket, which bills at the audio rate.
   */
  video?: boolean;
}

/**
 * Non-secret realtime model metadata. Safe to pass into shared context
 * preparation and extension context hooks — it carries no credentials or
 * endpoint configuration.
 */
export interface RealtimeModelMetadata {
  modelId: string;
  displayName?: string;
  contextSize: number;
  inputCapabilities: ModelInputCapabilities;
}

export type ResolvedRealtimeProvider =
  | {
      kind: 'openai-realtime';
      /** Non-secret metadata describing the resolved realtime model. */
      model: RealtimeModelMetadata;
      /** Credentials and endpoint configuration — provider construction only. */
      config: ResolvedOpenAIRealtimeConfig;
    }
  | {
      kind: 'openai-live';
      /** Non-secret metadata describing the resolved realtime model. */
      model: RealtimeModelMetadata;
      /** Credentials and endpoint configuration — provider construction only. */
      config: ResolvedOpenAILiveConfig;
    }
  | {
      kind: 'gemini-live';
      /** Non-secret metadata describing the resolved realtime model. */
      model: RealtimeModelMetadata;
      /** Credentials and endpoint configuration — provider construction only. */
      config: ResolvedGeminiLiveConfig;
    };

export interface ModelInfo {
  capabilities: ModelCapabilities;
  contextSize: number;
  contextSizeSource: ContextSizeSource;
  displayName: string | undefined;
  inputCapabilities: ModelInputCapabilities;
}

export function modelInfo(resolved: ResolvedModelConfig): ModelInfo {
  return {
    capabilities: resolved.capabilities,
    contextSize: resolved.contextSize,
    contextSizeSource: resolved.contextSizeSource,
    displayName: resolved.displayName,
    inputCapabilities: resolved.inputCapabilities,
  };
}

export type ConfigValidationErrorCode =
  | 'not_found'
  | 'already_exists'
  | 'type_mismatch'
  | 'referential_integrity'
  | 'environment_missing'
  | 'validation';

export class ConfigValidationError extends Error {
  readonly code: ConfigValidationErrorCode;

  constructor(
    message: string,
    options?: ErrorOptions & { code?: ConfigValidationErrorCode },
  ) {
    super(message, options);
    this.code = options?.code ?? 'validation';
  }

  override readonly name = 'ConfigValidationError';
}

export type ConfigListener = (
  config: Readonly<KlexConfig>,
) => void | Promise<void>;

export interface Config {
  start(): Promise<void>;
  close(): Promise<void>;
  /** Returns the persisted view. Environment placeholders are never expanded here. */
  get(): Readonly<KlexConfig>;
  /** Returns an ephemeral deep clone with environment placeholders expanded. */
  getRuntime(): Readonly<KlexConfig>;
  resolveEnvironment<T>(value: T): T;
  replace(input: unknown): Promise<Readonly<KlexConfig>>;
  mutate(fn: (config: KlexConfig) => KlexConfig): Promise<Readonly<KlexConfig>>;
  subscribe(listener: ConfigListener): () => void;
  getModelSelection<P extends ModelPurpose>(
    purpose: P,
  ): Readonly<ModelSelection[P]>;
  resolveModel(entry: ModelSelectionEntry): ResolvedModelConfig;
  resolveModelInfo(entry: ModelSelectionEntry): ModelInfo;
  getMcpServers(): Readonly<Record<string, McpServerConfig>>;
  resolveRealtimeProvider(): ResolvedRealtimeProvider | undefined;
  addMcpServer(
    name: string,
    server: McpServerConfig,
    options?: AddMcpServerOptions,
  ): Promise<Readonly<KlexConfig>>;
  updateMcpServer(
    name: string,
    server: McpServerConfig,
  ): Promise<Readonly<KlexConfig>>;
  removeMcpServer(name: string): Promise<Readonly<KlexConfig>>;
  writeModelSelection(selection: ModelSelection): Promise<Readonly<KlexConfig>>;
  writeProviderInstance(
    id: string,
    provider: ProviderConfig,
  ): Promise<Readonly<KlexConfig>>;
  deleteProviderInstance(id: string): Promise<Readonly<KlexConfig>>;
}

export interface AddMcpServerOptions {
  requireApprovalForAutonomousHttp?: boolean;
}

export interface ConfigDependencies {
  logging: RootLogger;
  dataDirectory: string;
  env?: Readonly<NodeJS.ProcessEnv>;
}

class ConfigModule implements Config {
  private config: KlexConfig | null = null;
  private metadata: LocalDataMetadata | undefined;
  private updateQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<ConfigListener>();

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      configPath: string;
      dataDirectory: string;
      env: Readonly<NodeJS.ProcessEnv>;
    },
  ) {}

  async start(): Promise<void> {
    if (this.config) return;
    try {
      const document = await readCurrentJsonStore<KlexConfig>(
        this.deps.configPath,
        CONFIG_STORE_DEFINITION,
        this.deps.dataDirectory,
      );
      if (!document)
        throw new Error(
          `Required config file not found at ${this.deps.configPath}`,
        );
      const input = document.payload;
      this.metadata = document.metadata;
      const parsed = this.parse(input);
      this.config = parsed;
      if (JSON.stringify(input) !== JSON.stringify(parsed)) {
        await this.persist(parsed);
      }
    } catch (error) {
      this.config = null;
      if (
        error instanceof ConfigValidationError ||
        error instanceof ZodError ||
        error instanceof SyntaxError
      ) {
        throw new Error(
          `Config at ${this.deps.configPath} is invalid: ${safeErrorMessage(error)}`,
          { cause: error },
        );
      }
      throw error;
    }

    this.deps.logger.info(
      { configPath: this.deps.configPath },
      'Config loaded',
    );
  }

  async close(): Promise<void> {
    this.listeners.clear();
    this.config = null;
  }

  get(): Readonly<KlexConfig> {
    return this.requireConfig();
  }

  getRuntime(): Readonly<KlexConfig> {
    return this.resolveEnvironment(this.requireConfig());
  }

  /** Resolve draft values with the same environment as persisted configuration. */
  resolveEnvironment<T>(value: T): T {
    return interpolateEnvironment(value, this.deps.env);
  }

  replace(input: unknown): Promise<Readonly<KlexConfig>> {
    const update = this.updateQueue.then(() => this.replaceNow(input));
    this.updateQueue = update.then(
      () => undefined,
      () => undefined,
    );
    return update;
  }

  mutate(
    fn: (config: KlexConfig) => KlexConfig,
  ): Promise<Readonly<KlexConfig>> {
    const update = this.updateQueue.then(() =>
      this.replaceNow(fn(this.requireConfig())),
    );
    this.updateQueue = update.then(
      () => undefined,
      () => undefined,
    );
    return update;
  }

  subscribe(listener: ConfigListener): () => void {
    this.requireConfig();
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getModelSelection<P extends ModelPurpose>(
    purpose: P,
  ): Readonly<ModelSelection[P]> {
    const config = this.getRuntime();
    return config.modelSelection[purpose].filter((entry) =>
      this.isValidModelReference(config, entry),
    ) as ModelSelection[P];
  }

  resolveModel(entry: ModelSelectionEntry): ResolvedModelConfig {
    const config = this.getRuntime();
    const provider = config.providers[entry.providerId];
    if (!provider) {
      throw new ConfigValidationError(
        `Model '${entry.modelId}' references unknown provider '${entry.providerId}'`,
        { code: 'not_found' },
      );
    }
    const definition = provider.knownModels?.[entry.modelId];
    return {
      providerId: entry.providerId,
      providerType: provider.type,
      modelId: entry.modelId,
      ...(definition?.kind && { kind: definition.kind }),
      settings: provider.settings,
      contextSize:
        definition?.contextSize ??
        config.defaultContextSize ??
        DEFAULT_CONTEXT_SIZE,
      contextSizeSource:
        definition?.contextSize === undefined ? 'default' : 'user',
      ...(definition?.displayName && { displayName: definition.displayName }),
      capabilities: definition?.capabilities ?? {},
      inputCapabilities: definition?.capabilities?.input ?? {},
      ...(entry.providerOptions && { providerOptions: entry.providerOptions }),
    };
  }

  resolveModelInfo(entry: ModelSelectionEntry): ModelInfo {
    return modelInfo(this.resolveModel(entry));
  }

  resolveRealtimeProvider(): ResolvedRealtimeProvider | undefined {
    const reference = this.getRuntime().modelSelection.voice.sts.find((entry) =>
      this.isValidModelReference(this.getRuntime(), entry),
    );
    if (!reference) return undefined;
    const resolved = this.resolveModel(reference);
    if (!isRealtimeProviderType(resolved.providerType)) {
      throw new ConfigValidationError(
        `Realtime speech requires an 'openai', 'google-gemini' or 'klex-cloud' provider, received '${resolved.providerType}'`,
        { code: 'type_mismatch' },
      );
    }
    const apiKey = stringSetting(resolved.settings, 'apiKey');
    if (!apiKey) {
      throw new ConfigValidationError(
        resolved.providerType === 'google-gemini'
          ? 'Realtime Google Gemini provider requires an API key'
          : resolved.providerType === 'klex-cloud'
            ? 'Realtime Klex Cloud provider requires an API key'
            : 'Realtime OpenAI provider requires an API key',
      );
    }
    const baseUrl =
      stringSetting(resolved.settings, 'baseUrl') ??
      'https://api.openai.com/v1';
    const model = {
      modelId: resolved.modelId,
      ...(resolved.displayName !== undefined && {
        displayName: resolved.displayName,
      }),
      contextSize: resolved.contextSize,
      inputCapabilities: resolved.inputCapabilities,
    };
    if (resolved.providerType === 'klex-cloud') {
      const protocol = resolveKlexCloudProtocol(
        resolved.settings,
        resolved.modelId,
      );
      if (protocol === 'gemini-live') {
        const api = geminiLiveApi(resolved.modelId);
        const realtimeBaseUrl = klexCloudRealtimeBaseUrl(resolved.settings);
        const thinkingLevel = resolveGeminiLiveThinkingLevel(
          resolved.providerOptions,
        );
        return {
          kind: 'gemini-live',
          model,
          config: {
            ...(reference.voiceId !== undefined && {
              voiceId: reference.voiceId,
            }),
            modelId: resolved.modelId,
            apiKey,
            ...(api === 'live-interactions'
              ? {
                  api,
                  websocketUrl:
                    geminiLiveInteractionsWebSocketUrl(realtimeBaseUrl),
                }
              : {
                  websocketUrl: geminiLiveGatewayWebSocketUrl(realtimeBaseUrl),
                }),
            headers: { Authorization: `Bearer ${apiKey}` },
            ...(thinkingLevel !== undefined && { thinkingLevel }),
          },
        };
      }
      if (protocol !== 'openai-live') {
        throw new ConfigValidationError(
          `Klex Cloud realtime speech requires a model on the 'openai-live' or 'gemini-live' protocol, received '${resolved.modelId}'`,
          { code: 'type_mismatch' },
        );
      }
      return {
        kind: 'openai-live',
        model,
        config: {
          ...(reference.voiceId !== undefined && {
            voiceId: reference.voiceId,
          }),
          modelId: resolved.modelId,
          apiKey,
          baseUrl: klexCloudRealtimeBaseUrl(resolved.settings),
          ...resolveOpenAILiveOptions(resolved.providerOptions),
        },
      };
    }
    if (resolved.providerType === 'google-gemini') {
      const baseUrl =
        stringSetting(resolved.settings, 'baseUrl') ??
        'https://generativelanguage.googleapis.com';
      const thinkingLevel = resolveGeminiLiveThinkingLevel(
        resolved.providerOptions,
      );
      const api = geminiLiveApi(resolved.modelId);
      return {
        kind: 'gemini-live',
        model,
        config: {
          ...(reference.voiceId !== undefined && {
            voiceId: reference.voiceId,
          }),
          modelId: resolved.modelId,
          apiKey,
          ...(api === 'live-interactions'
            ? {
                api,
                websocketUrl: geminiLiveInteractionsWebSocketUrl(baseUrl),
                headers: { 'x-goog-api-key': apiKey },
              }
            : { websocketUrl: geminiLiveWebSocketUrl(baseUrl, apiKey) }),
          ...(thinkingLevel !== undefined && { thinkingLevel }),
        },
      };
    }
    if (isOpenAILiveModelId(resolved.modelId)) {
      return {
        kind: 'openai-live',
        model,
        config: {
          ...(reference.voiceId !== undefined && {
            voiceId: reference.voiceId,
          }),
          modelId: resolved.modelId,
          apiKey,
          baseUrl,
          ...resolveOpenAILiveOptions(resolved.providerOptions),
        },
      };
    }
    return {
      kind: 'openai-realtime',
      model,
      config: {
        ...(reference.voiceId !== undefined && { voiceId: reference.voiceId }),
        modelId: resolved.modelId,
        apiKey,
        websocketUrl: openAIRealtimeWebSocketUrl(baseUrl, resolved.modelId),
      },
    };
  }

  getMcpServers(): Readonly<Record<string, McpServerConfig>> {
    return this.getRuntime().mcpServers;
  }

  async addMcpServer(
    name: string,
    server: McpServerConfig,
    options?: AddMcpServerOptions,
  ): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => {
      assertMissing(current.mcpServers, name, 'MCP server');
      const nextServer =
        options?.requireApprovalForAutonomousHttp &&
        !('command' in server) &&
        current.allowAutonomousMcpServers === false &&
        server.approvalRequired !== true
          ? { ...server, approvalRequired: true }
          : server;
      return {
        ...current,
        mcpServers: { ...current.mcpServers, [name]: nextServer },
      };
    });
  }

  async updateMcpServer(
    name: string,
    server: McpServerConfig,
  ): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => {
      assertPresent(current.mcpServers, name, 'MCP server');
      return {
        ...current,
        mcpServers: { ...current.mcpServers, [name]: server },
      };
    });
  }

  async removeMcpServer(name: string): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => {
      assertPresent(current.mcpServers, name, 'MCP server');
      const servers = { ...current.mcpServers };
      delete servers[name];
      return { ...current, mcpServers: servers };
    });
  }

  async writeModelSelection(
    selection: ModelSelection,
  ): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => ({
      ...current,
      modelSelection: selection,
    }));
  }

  async writeProviderInstance(
    id: string,
    provider: ProviderConfig,
  ): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => ({
      ...current,
      providers: { ...current.providers, [id]: provider },
    }));
  }

  async deleteProviderInstance(id: string): Promise<Readonly<KlexConfig>> {
    return this.mutate((current) => {
      const providers = { ...current.providers };
      delete providers[id];
      return { ...current, providers };
    });
  }

  private async replaceNow(input: unknown): Promise<Readonly<KlexConfig>> {
    this.requireConfig();
    const config = this.parse(input);
    await this.persist(config);
    this.config = config;
    this.deps.logger.info('Config updated');
    this.publish(config);
    return config;
  }

  private async persist(config: KlexConfig): Promise<void> {
    try {
      this.metadata = await writeJsonStoreDocument(
        this.deps.configPath,
        CONFIG_STORE_DEFINITION,
        config,
        KLEX_VERSION,
        this.metadata,
      );
    } catch (error) {
      throw new Error(`Failed to persist config at ${this.deps.configPath}`, {
        cause: error,
      });
    }
  }

  private parse(input: unknown): KlexConfig {
    try {
      const parsed = parseKlexConfig(input);
      // Validate interpolation without retaining the materialized secret-bearing view.
      interpolateEnvironment(parsed, this.deps.env);
      return parsed;
    } catch (error) {
      if (error instanceof ConfigValidationError) throw error;
      if (error instanceof ZodError) {
        throw new ConfigValidationError(error.message, { cause: error });
      }
      throw new ConfigValidationError(safeErrorMessage(error), {
        cause: error,
      });
    }
  }

  private isValidModelReference(
    config: Readonly<KlexConfig>,
    entry: ModelSelectionEntry,
  ): boolean {
    return config.providers[entry.providerId] !== undefined;
  }

  private publish(config: Readonly<KlexConfig>): void {
    for (const listener of this.listeners) {
      try {
        void Promise.resolve(listener(config)).catch((error: unknown) => {
          this.deps.logger.error({ error }, 'Config subscriber failed');
        });
      } catch (error) {
        this.deps.logger.error({ error }, 'Config subscriber failed');
      }
    }
  }

  private requireConfig(): KlexConfig {
    if (!this.config) throw new Error('Config has not been started');
    return this.config;
  }
}

/**
 * Recursively materializes `${env:NAME}` placeholders in string values only.
 * `$${env:NAME}` escapes a placeholder and becomes the literal `${env:NAME}`.
 */
export function interpolateEnvironment<T>(
  value: T,
  env: Readonly<NodeJS.ProcessEnv>,
): T {
  if (typeof value === 'string') {
    return interpolateString(value, env) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvironment(item, env)) as T;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        interpolateEnvironment(item, env),
      ]),
    ) as T;
  }
  return value;
}

function interpolateString(
  value: string,
  env: Readonly<NodeJS.ProcessEnv>,
): string {
  return value.replace(
    /(\$?)\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_match, escaped: string, name: string) => {
      if (escaped === '$') return `\${env:${name}}`;
      const replacement = env[name];
      if (replacement === undefined) {
        throw new ConfigValidationError(
          `Required environment variable '${name}' is not defined`,
          { code: 'environment_missing' },
        );
      }
      return replacement;
    },
  );
}

function assertMissing(
  record: Readonly<Record<string, unknown>>,
  name: string,
  kind: string,
): void {
  if (record[name] !== undefined) {
    throw new ConfigValidationError(`${kind} '${name}' already exists`, {
      code: 'already_exists',
    });
  }
}

function assertPresent(
  record: Readonly<Record<string, unknown>>,
  name: string,
  kind: string,
): void {
  if (record[name] === undefined) {
    throw new ConfigValidationError(`${kind} '${name}' not found`, {
      code: 'not_found',
    });
  }
}

function stringSetting(
  settings: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = settings[key];
  return typeof value === 'string' ? value.trim() : undefined;
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Invalid configuration';
}

const REALTIME_PROVIDER_TYPES = ['openai', 'google-gemini', 'klex-cloud'];

function isRealtimeProviderType(type: string): boolean {
  return REALTIME_PROVIDER_TYPES.includes(type);
}

/**
 * Klex Cloud wire protocol of a model. `gemini-live` comes only from the name
 * rule: the persisted `protocols` setting does not accept it, so older
 * releases keep reading configs written by this one.
 */
export type KlexCloudModelProtocol = KlexCloudProtocol | 'gemini-live';

/** Gemini Live models the gateway prices; translate and transcribe are not. */
export function isKlexCloudGeminiLiveModel(modelId: string): boolean {
  return (
    /^(?:google\/)?gemini-[\w.-]*(?:live|native-audio)/i.test(modelId) &&
    !/translate|transcribe/i.test(modelId)
  );
}

/**
 * Google closes BidiGenerateContent with 1007 for models that only run on the
 * Live Interactions API.
 * See https://ai.google.dev/gemini-api/docs/live-api/duplex.
 */
export function geminiLiveApi(modelId: string): GeminiLiveApi {
  return /^(?:models\/|google\/)?gemini-live-duplex-/i.test(modelId)
    ? 'live-interactions'
    : 'bidi-generate-content';
}

/**
 * Per-model Klex Cloud protocol: the `protocols` setting, then name rules,
 * then Responses. Never derived from discovery, which is lost on restart; a
 * model must not change wire format mid-session.
 */
export function resolveKlexCloudProtocol(
  settings: Readonly<Record<string, unknown>>,
  modelId: string,
): KlexCloudModelProtocol {
  const protocols = settings.protocols;
  const configured =
    typeof protocols === 'object' &&
    protocols !== null &&
    !Array.isArray(protocols)
      ? (protocols as Record<string, unknown>)[modelId]
      : undefined;
  const match = KLEX_CLOUD_PROTOCOLS.find(
    (protocol) => protocol === configured,
  );
  if (match) return match;
  if (/^(?:[^/]+\/)?gpt-live-/i.test(modelId)) return 'openai-live';
  if (isKlexCloudGeminiLiveModel(modelId)) return 'gemini-live';
  if (/^(?:[^/]+\/)?gpt-audio-/i.test(modelId)) return 'chat-completions';
  if (/^(?:anthropic\/|claude-)/i.test(modelId)) return 'anthropic-messages';
  return 'responses';
}

/** Realtime API root for Klex Cloud: `realtimeBaseUrl`, else `baseUrl`. */
export function klexCloudRealtimeBaseUrl(
  settings: Readonly<Record<string, unknown>>,
): string {
  const root =
    stringSetting(settings, 'realtimeBaseUrl') ??
    stringSetting(settings, 'baseUrl');
  if (!root)
    throw new ConfigValidationError(
      'Realtime Klex Cloud provider requires a baseUrl',
    );
  return root;
}

/** GPT-Live models (and their dated snapshots) on the direct OpenAI provider. */
export function isOpenAILiveModelId(modelId: string): boolean {
  return /^gpt-live-1(?:\.[12])?(?:-\d{4}-\d{2}-\d{2})?$/.test(modelId);
}

function resolveOpenAILiveOptions(
  providerOptions:
    | Readonly<Record<string, Record<string, unknown>>>
    | undefined,
): Pick<ResolvedOpenAILiveConfig, 'speechEagerness' | 'video'> {
  const live = providerOptions?.openai?.live;
  if (live === undefined) return {};
  if (typeof live !== 'object' || live === null || Array.isArray(live)) {
    throw new ConfigValidationError(
      'GPT-Live provider option must be an object',
    );
  }
  const { speechEagerness, video } = live as Record<string, unknown>;
  if (
    speechEagerness !== undefined &&
    !GPT_LIVE_SPEECH_EAGERNESS.some((level) => level === speechEagerness)
  ) {
    throw new ConfigValidationError(
      `GPT-Live speechEagerness must be one of ${GPT_LIVE_SPEECH_EAGERNESS.join(', ')}`,
    );
  }
  if (video !== undefined && typeof video !== 'boolean') {
    throw new ConfigValidationError('GPT-Live video must be a boolean');
  }
  return {
    ...(speechEagerness !== undefined && {
      speechEagerness: speechEagerness as GPTLiveSpeechEagerness,
    }),
    ...(video !== undefined && { video }),
  };
}

function resolveGeminiLiveThinkingLevel(
  providerOptions:
    | Readonly<Record<string, Record<string, unknown>>>
    | undefined,
): GeminiLiveThinkingLevel | undefined {
  const live = providerOptions?.google?.live;
  if (live === undefined) return undefined;
  if (typeof live !== 'object' || live === null || Array.isArray(live)) {
    throw new ConfigValidationError(
      'Gemini Live provider option must be an object',
    );
  }
  const thinkingLevel = (live as Record<string, unknown>).thinkingLevel;
  if (thinkingLevel === undefined) return undefined;
  const normalized =
    typeof thinkingLevel === 'string' ? thinkingLevel.toLowerCase() : '';
  if (!GEMINI_LIVE_THINKING_LEVELS.some((level) => level === normalized)) {
    throw new ConfigValidationError(
      `Gemini Live thinkingLevel must be one of ${GEMINI_LIVE_THINKING_LEVELS.join(', ')}`,
    );
  }
  return normalized as GeminiLiveThinkingLevel;
}

/**
 * Resolves a realtime endpoint below an API root. `http:` maps to `ws:` and
 * `https:` to `wss:`; `ws:` and `wss:` roots are kept. A root that already
 * ends with `path` is not extended again.
 */
function realtimeWebSocketUrl(endpointUrl: string, path: string): URL {
  const url = new URL(endpointUrl);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  const root = url.pathname.replace(/\/+$/, '');
  url.pathname = root.endsWith(`/${path}`) ? root : `${root}/${path}`;
  return url;
}

const GEMINI_LIVE_PATH =
  'ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export function geminiLiveWebSocketUrl(
  endpointUrl: string,
  apiKey: string,
): string {
  const url = realtimeWebSocketUrl(endpointUrl, GEMINI_LIVE_PATH);
  url.search = '';
  url.searchParams.set('key', apiKey);
  return url.toString();
}

/** Google's Live Interactions WebSocket; the gateway mirrors its path. */
export function geminiLiveInteractionsWebSocketUrl(
  endpointUrl: string,
): string {
  const url = realtimeWebSocketUrl(endpointUrl, 'v1beta/interactions/live');
  url.search = '';
  return url.toString();
}

/** The gateway serves Gemini Live at Google's path below its API root. */
export function geminiLiveGatewayWebSocketUrl(endpointUrl: string): string {
  const url = realtimeWebSocketUrl(endpointUrl, GEMINI_LIVE_PATH);
  url.search = '';
  return url.toString();
}

export function openAIRealtimeWebSocketUrl(
  endpointUrl: string,
  modelId: string,
): string {
  const url = realtimeWebSocketUrl(endpointUrl, 'realtime');
  url.search = '';
  url.searchParams.set('model', modelId);
  return url.toString();
}

export function openAILiveWebSocketUrl(endpointUrl: string): string {
  return realtimeWebSocketUrl(endpointUrl, 'live/sessions').toString();
}

/** HTTP endpoint that creates a GPT-Live WebRTC session from an SDP offer. */
export function openAILiveSessionsUrl(endpointUrl: string): string {
  const url = realtimeWebSocketUrl(endpointUrl, 'live/sessions');
  if (url.protocol === 'wss:') url.protocol = 'https:';
  else if (url.protocol === 'ws:') url.protocol = 'http:';
  return url.toString();
}

export function createConfig(deps: ConfigDependencies): Config {
  return new ConfigModule({
    logger: deps.logging.child({
      name: 'config',
      bindings: { module: 'config' },
    }),
    configPath: join(deps.dataDirectory, CONFIG_FILE_NAME),
    dataDirectory: deps.dataDirectory,
    env: deps.env ?? process.env,
  });
}
