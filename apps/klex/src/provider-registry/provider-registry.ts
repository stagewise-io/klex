import { createHash, randomBytes } from 'node:crypto';

import type {
  Experimental_EvaluationModelV4 as EvaluationModelV4,
  JSONObject,
  LanguageModelV4,
} from '@ai-sdk/provider';
import { z } from 'zod';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import {
  type Config,
  type ContextSizeSource,
  getProviderSettingsJsonSchema,
  type InstinctModelSelectionEntry,
  isProviderSecretSetting,
  type ModelCapabilities,
  type ModelDefinition,
  type ModelInfo,
  type ModelKind,
  type ModelSelection,
  type ModelSelectionEntry,
  modelInfo,
  modelSelectionSchema,
  type ProviderType,
  parseProviderSettings,
  providerSettingKeysForAuthMode,
  type ResolvedModelConfig,
  type ResolvedRealtimeProvider,
  resolveKlexCloudProtocol,
} from '@/config';

import { ProviderCredentialManager } from './authorization/credential-manager';
import type { ProviderCredentialStore } from './authorization/credential-store';
import { DeviceAuthorizations } from './authorization/device-authorizations';
import {
  type EffortCapability,
  type EffortIntent,
  type EffortResolution,
  resolveEffort,
  reviewedEffortCapability,
} from './effort';
import {
  isValidContextSize,
  mergeProviderModels,
  withValidContextSize,
} from './model-metadata';
import {
  ModelValidation,
  type ModelValidationInput,
  type ModelValidationResult,
  modelValidationResult,
} from './model-validation';
import type { ProviderModelWindowStore } from './model-window-store';
import { isGeminiVoiceId } from './providers/voice-catalogs';
import { withRemoteInputMapping } from './remote-input';
import { createVoiceOperations } from './voice-operations';

export type { ProviderType } from '@/config';
export type ProviderInstanceId = string;
export type ProviderSettings = Record<string, unknown>;
export type ProviderSettingsPatch = Record<string, unknown | null>;

export interface ProviderInstancePatch {
  settings?: ProviderSettingsPatch;
  /** `null` clears the display name. */
  displayName?: string | null;
}

export type ProviderErrorCode =
  | 'available'
  | 'dependency_missing'
  | 'authentication_required'
  | 'invalid_configuration'
  | 'not_found'
  | 'unsupported_platform'
  | 'connectivity_failed'
  | 'discovery_failed'
  | 'unsupported_operation'
  | 'rate_limited'
  | 'conflict'
  | 'referential_integrity'
  | 'internal_error';

export interface ProviderOperationFailure {
  ok: false;
  code: Exclude<ProviderErrorCode, 'available'>;
  message: string;
  remediation?: string;
}

export interface ProviderOperationSuccess<T = undefined> {
  ok: true;
  code: 'available';
  value: T;
}

export type ProviderOperationResult<T = undefined> =
  | ProviderOperationSuccess<T>
  | ProviderOperationFailure;

export type ProviderModelDiscoveryResult = ProviderOperationResult<
  readonly ProviderModel[]
> & {
  /** A partial catalog must not evict previously discovered models. */
  partial?: boolean;
};

export interface ProviderCapabilities {
  modelDiscovery: boolean;
  voiceDiscovery: boolean;
  voicePreview: boolean;
  connectivityTest: boolean;
  customModels: boolean;
  generation: boolean;
  evaluation: boolean;
  /** The provider can sign in interactively through registry-owned credentials. */
  interactiveAuthorization: boolean;
}

export interface ProviderMetadata {
  displayName: string;
  description: string;
  logoSvg?: string;
  documentationUrl?: string;
  capabilities: ProviderCapabilities;
}

export type ModelMetadataSource =
  | 'discovered'
  | 'shared-catalog'
  | 'provider-family'
  | 'provider-exact'
  | 'user';

export interface ModelMetadataProvenance {
  source: ModelMetadataSource;
  documentationUrl?: string;
  reviewedAt?: string;
}

export interface ProviderModel {
  /** Transient reasoning controls, scoped to this provider discovery snapshot. */
  effort?: EffortCapability;
  modelId: string;
  /** Provider-reported creation or release time, normalized to UTC. */
  createdAt?: string;
  kind?: ModelKind;
  displayName?: string;
  contextSize?: number;
  capabilities?: ModelCapabilities;
  provenance?: ModelMetadataProvenance[];
}

export interface ProviderVoice {
  voiceId: string;
  displayName: string;
  description?: string;
  /** Always false: previews are static samples on the Klex website. */
  isPreviewAvailable: boolean;
}

export interface ProviderVoiceList {
  defaultVoiceId?: string;
  voices: readonly ProviderVoice[];
  stale?: boolean;
}

export interface ProviderInstance {
  id: ProviderInstanceId;
  type: ProviderType;
  /** User-chosen label for this instance; absent means none was set. */
  displayName?: string;
  settings: ProviderSettings;
  knownModels?: Record<string, Omit<ProviderModel, 'modelId'>>;
}

export interface ProviderConnectionResult {
  latencyMs: number;
  target?: string;
}

/** Registry-owned credential obtained through interactive authorization. */
export interface ProviderCredential {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  /** ISO timestamp of access-token expiry, when known. */
  expiresAt?: string;
  accountId?: string;
}

/** Sign-in capability shown to the user. Never log it. */
export interface DeviceAuthorizationChallenge {
  verificationUri: string;
  userCode: string;
  /** ISO timestamp after which the attempt can no longer succeed. */
  expiresAt: string;
  intervalMs: number;
  /** Opaque provider state passed back to `poll`. */
  handle: unknown;
}

export type DeviceAuthorizationPollResult =
  | { status: 'pending' }
  | { status: 'authorized'; credential: ProviderCredential };

/**
 * Interactive authorization protocol. The registry owns storage, polling,
 * refresh serialization and lifecycle; the provider owns only HTTP exchanges.
 * Return `authentication_required` for permanent failures (denied sign-in,
 * revoked or reused refresh token); other failure codes are treated as
 * transient.
 */
export interface ProviderAuthorization {
  method: 'device-code';
  isRequired(settings: ProviderSettings): boolean;
  /**
   * Settings the credential is bound to, e.g. the endpoint it is sent to.
   * The registry discards the credential when this value changes so a
   * settings edit cannot redirect a bearer token to a different host.
   */
  credentialScope?(settings: ProviderSettings): string;
  start(
    instance: ProviderInstance,
    signal: AbortSignal,
  ): Promise<ProviderOperationResult<DeviceAuthorizationChallenge>>;
  poll(
    instance: ProviderInstance,
    handle: unknown,
    signal: AbortSignal,
  ): Promise<ProviderOperationResult<DeviceAuthorizationPollResult>>;
  refresh(
    instance: ProviderInstance,
    credential: ProviderCredential,
    signal: AbortSignal,
  ): Promise<ProviderOperationResult<ProviderCredential>>;
}

/** Per-instance access to registry-owned credentials. */
export interface ProviderContext {
  /** Raw discovery snapshot from the settings-scoped, non-persisted cache. */
  discoveredModel?(modelId: string): ProviderModel | undefined;
  /** Current credential, refreshed first when it is about to expire. */
  credential(): Promise<ProviderCredential | undefined>;
  /** Force one refresh, e.g. after a 401. */
  invalidate(): Promise<ProviderCredential | undefined>;
}

export type ProviderAuthorizationStatus =
  | 'required'
  | 'pending'
  | 'authorized'
  | 'expired'
  | 'failed'
  | 'revoked';

export interface ProviderAuthorizationInfo {
  method: 'device-code';
  status: ProviderAuthorizationStatus;
  accountId?: string;
  pending?: { id: string; expiresAt: string };
  message?: string;
}

export interface ProviderAuthorizationStarted {
  id: string;
  verificationUri: string;
  userCode: string;
  expiresAt: string;
}

export interface ProviderDefinition {
  type: ProviderType;
  /** Developer guidance: intended service/protocol, authentication, adjacent types, and when to use an alternative. */
  usageGuidance: string;
  metadata: Omit<ProviderMetadata, 'capabilities'>;
  preflightCreate?(
    settings: ProviderSettings,
    signal: AbortSignal,
  ): Promise<ProviderOperationResult>;
  authorization?: ProviderAuthorization;
  createLanguageModel?(
    instance: ProviderInstance,
    modelId: string,
    context?: ProviderContext,
  ): LanguageModelV4;
  createEvaluationModel?(
    instance: ProviderInstance,
    modelId: string,
    context?: ProviderContext,
  ): EvaluationModelV4;
  discoverModels?(
    instance: ProviderInstance,
    signal: AbortSignal,
    context?: ProviderContext,
  ): Promise<ProviderModelDiscoveryResult>;
  listVoices?(
    instance: ProviderInstance,
    modelId: string,
    signal: AbortSignal,
  ): Promise<ProviderOperationResult<ProviderVoiceList>>;
  /** `settings` are the provider entry's, for types whose catalog depends on them. */
  resolveModelMetadata?(
    modelId: string,
    settings?: Readonly<Record<string, unknown>>,
  ): Omit<ProviderModel, 'modelId'> | undefined;
  /**
   * Metadata that outranks `knownModels`, for providers whose config is
   * written by a managed service that should send only model IDs. Merged
   * field by field above every other layer.
   */
  resolveAuthoritativeModelMetadata?(
    modelId: string,
    settings?: Readonly<Record<string, unknown>>,
  ): Omit<ProviderModel, 'modelId'> | undefined;
  /**
   * The window the server really uses for this model right now, for a
   * server that can say (a model list gives only the model's maximum). It
   * caps every other source. Undefined when the server cannot tell.
   */
  resolveServedContextSize?(
    instance: ProviderInstance,
    modelId: string,
    signal: AbortSignal,
  ): Promise<ServedContextSize | undefined>;
  /**
   * How the bot owner gives this provider's models a bigger window, shown
   * when Klex's system prompt and tools do not fit the window it has.
   */
  contextSizeRemediation?: string;
  /**
   * The server cuts a prompt longer than its window instead of rejecting
   * it, and reports only the tokens it kept.
   */
  silentlyTruncatesInput?: boolean;
  /**
   * Reviewed reasoning controls for a model on an endpoint with a custom
   * `baseUrl`, which otherwise needs its own capability evidence.
   */
  resolveEffortCapability?(
    instance: ProviderInstance,
    modelId: string,
  ): EffortCapability | undefined;
  testConnection(
    instance: ProviderInstance,
    signal: AbortSignal,
    context?: ProviderContext,
  ): Promise<ProviderOperationResult<ProviderConnectionResult>>;
}

export interface ProviderTypeInfo extends ProviderMetadata {
  type: ProviderType;
  settingsSchema: Record<string, unknown>;
}

export interface ResolvedProviderModel extends ProviderModel {
  source: 'discovered' | 'manual' | 'merged';
  /** Where `contextSize` came from; `default` when no source knows it. */
  contextSizeSource: ContextSizeSource;
}

export interface ModelSelectionWarning {
  modelId: string;
  message: string;
}

export interface ModelSelectionUpdate {
  selection: ModelSelection;
  warnings: readonly ModelSelectionWarning[];
}

export interface ProviderInstanceInfo {
  id: ProviderInstanceId;
  type: ProviderType;
  displayName?: string;
  settings: SerializedProviderSettings;
  knownModels?: Record<string, ModelDefinition>;
  metadata: ProviderMetadata;
  /** Present when the instance's settings require interactive authorization. */
  authorization?: ProviderAuthorizationInfo;
  operations: {
    update: { available: true };
    remove:
      | { available: true }
      | {
          available: false;
          code: 'referential_integrity';
          message: string;
          remediation: string;
        };
  };
}

export type SerializedProviderSettings = Record<
  string,
  unknown | { configured: boolean }
>;

export type InstinctModelCandidate =
  | {
      readonly status: 'unavailable';
      readonly entry: InstinctModelSelectionEntry;
    }
  | {
      readonly status: 'ready';
      readonly entry: InstinctModelSelectionEntry;
      readonly providerType: ProviderType;
      readonly api: 'generation';
      readonly model: LanguageModelV4;
    }
  | {
      readonly status: 'ready';
      readonly entry: InstinctModelSelectionEntry;
      readonly providerType: ProviderType;
      readonly api: 'evaluation';
      readonly model: EvaluationModelV4;
    };

export interface ServedContextSize {
  contextSize: number;
  /** The model's own maximum, when the server reports it. */
  maxContextSize?: number;
}

export interface ProviderModelResolver {
  resolveInstinctCandidates(
    entries: readonly InstinctModelSelectionEntry[],
  ): readonly InstinctModelCandidate[];
  getLanguageModel(reference: ModelSelectionEntry): LanguageModelV4;
  resolveModel(reference: ModelSelectionEntry): ResolvedModelConfig;
  resolveModelInfo(reference: ModelSelectionEntry): ModelInfo;
  /**
   * Asks the provider which window it serves the model with, when it can
   * say. At most every 15 seconds per model; never throws.
   */
  refreshServedContextSize?(
    reference: ModelSelectionEntry,
    signal?: AbortSignal,
  ): Promise<void>;
  resolveEffort?(
    reference: ModelSelectionEntry,
    intent: EffortIntent,
    options?: { maxOutputTokens?: number },
  ): EffortResolution;
}

export interface ProviderRegistry extends ProviderModelResolver {
  listVoices(
    id: string,
    modelId: string,
    refresh?: boolean,
    signal?: AbortSignal,
  ): Promise<ProviderOperationResult<ProviderVoiceList>>;
  start(): Promise<void>;
  close(): Promise<void>;
  listProviderTypes(): readonly ProviderTypeInfo[];
  serializeSettings(
    type: ProviderType,
    settings: ProviderSettings,
  ): SerializedProviderSettings;
  /** Explicitly opt into resolved secrets. Callers must enforce authorization. */
  listInstances(options?: {
    includeSecrets?: boolean;
  }): readonly ProviderInstanceInfo[];
  resolveRealtimeProvider(): ResolvedRealtimeProvider | undefined;
  preflightCreate(
    type: ProviderType,
    settings: unknown,
  ): Promise<ProviderOperationResult<ProviderSettings>>;
  addInstance(
    instance: ProviderInstance,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>>;
  updateInstance(
    id: ProviderInstanceId,
    patch: ProviderInstancePatch,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>>;
  removeInstance(id: ProviderInstanceId): Promise<ProviderOperationResult>;
  addKnownModel(
    id: ProviderInstanceId,
    modelId: string,
    definition: ModelDefinition,
  ): Promise<ProviderOperationResult>;
  updateKnownModel(
    id: ProviderInstanceId,
    modelId: string,
    patch: Partial<ModelDefinition>,
  ): Promise<ProviderOperationResult>;
  removeKnownModel(
    id: ProviderInstanceId,
    modelId: string,
  ): Promise<ProviderOperationResult>;
  updateModelSelection(
    patch: Partial<ModelSelection>,
  ): Promise<ProviderOperationResult<ModelSelectionUpdate>>;
  listModels(
    id: ProviderInstanceId,
    refresh?: boolean,
  ): Promise<ProviderOperationResult<readonly ResolvedProviderModel[]>>;
  validateModel(
    input: ModelValidationInput,
    signal?: AbortSignal,
  ): Promise<ModelValidationResult>;
  testConnection(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult<ProviderConnectionResult>>;
  /** Start or return the live sign-in. The result is a capability; never log it. */
  startAuthorization(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult<ProviderAuthorizationStarted>>;
  cancelAuthorization(id: ProviderInstanceId): Promise<ProviderOperationResult>;
  signOut(id: ProviderInstanceId): Promise<ProviderOperationResult>;
}

export interface ProviderRegistryDependencies {
  logging: RootLogger;
  definitions: readonly ProviderDefinition[];
  config?: Config;
  credentials?: ProviderCredentialStore;
  modelWindows?: ProviderModelWindowStore;
  issues?: BotIssueReporter;
}

class ProviderRegistryModule implements ProviderRegistry {
  private readonly definitions: ReadonlyMap<ProviderType, ProviderDefinition>;
  private started = false;
  private readonly voices = createVoiceOperations();
  private readonly modelValidation = new ModelValidation();
  private unsubscribe: (() => void) | undefined;
  private readonly modelCache = new Map<
    ProviderInstanceId,
    ModelListSnapshot & {
      models: readonly ProviderModel[];
      fetchedAt: number;
    }
  >();
  private readonly pendingDiscovery = new Map<
    ProviderInstanceId,
    ModelListSnapshot & {
      request: Promise<ProviderOperationResult<readonly ProviderModel[]>>;
    }
  >();
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly signatureSalt = randomBytes(32);
  /** Bot-issue scope to model, for models whose window is currently a guess. */
  private readonly guessedWindows = new Map<string, ModelSelectionEntry>();
  private readonly servedWindows = new Map<
    string,
    ModelListSnapshot & {
      contextSize: number;
      maxContextSize?: number;
      checkedAt: number;
    }
  >();
  private readonly pendingServedWindows = new Map<string, Promise<void>>();
  /** Per provider, the snapshot and models its last background list was for. */
  private readonly learnAttempted = new Map<
    ProviderInstanceId,
    ModelListSnapshot & { wanted: string }
  >();

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      definitions: readonly ProviderDefinition[];
      config?: Config;
      credentials?: ProviderCredentialStore;
      modelWindows?: ProviderModelWindowStore;
      issues?: BotIssueReporter;
    },
  ) {
    this.definitions = validateDefinitions(deps.definitions);
    const runHook = this.runHook.bind(this);
    this.credentials = new ProviderCredentialManager({
      ...(deps.credentials && { store: deps.credentials }),
      runHook,
      logger: deps.logger,
    });
    this.authorizations = new DeviceAuthorizations({
      runHook,
      credentials: this.credentials,
      logger: deps.logger,
      onAuthorized: (id) => {
        this.modelCache.delete(id);
        this.pendingDiscovery.delete(id);
        this.learnAttempted.delete(id);
        this.learnSelectedWindows();
      },
    });
  }

  private readonly credentials: ProviderCredentialManager;
  private readonly authorizations: DeviceAuthorizations;

  /**
   * A config change drops only the model lists it made stale: those of a
   * provider that was removed or whose type or settings changed. Choosing a
   * model or editing another provider keeps every learned window.
   */
  private dropStaleModelLists(): void {
    for (const [id, snapshot] of this.modelCache)
      if (!this.isCurrentModelList(id, snapshot)) this.modelCache.delete(id);
    for (const [id, snapshot] of this.pendingDiscovery)
      if (!this.isCurrentModelList(id, snapshot))
        this.pendingDiscovery.delete(id);
    for (const [id, snapshot] of this.learnAttempted)
      if (!this.isCurrentModelList(id, snapshot))
        this.learnAttempted.delete(id);
  }

  private isCurrentModelList(
    id: ProviderInstanceId,
    snapshot: ModelListSnapshot,
  ): boolean {
    if (!this.started) return false;
    const instance = this.getInstance(id);
    return (
      instance.ok &&
      instance.value.type === snapshot.type &&
      this.settingsSignature(instance.value.settings) === snapshot.signature
    );
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.credentials.load();
    await this.deps.modelWindows?.load();
    this.unsubscribe = this.deps.config?.subscribe(() => {
      this.voices.invalidate((id, signature) => {
        const instance = this.getInstance(id);
        return (
          instance.ok &&
          this.settingsSignature(instance.value.settings) === signature
        );
      });
      this.dropStaleModelLists();
      this.resolveUnselectedGuesses();
      this.learnSelectedWindows();
    });
    this.started = true;
    this.deps.logger.info(
      { providerTypeCount: this.definitions.size },
      'Provider registry started',
    );
    this.learnSelectedWindows();
  }

  /**
   * Lists, in the background, each provider whose selected models still
   * have a guessed or saved window and are not all in its current cached
   * list. A bot without a screen never opens the model picker, so this is
   * how it learns them. A provider is tried once per type, settings and set
   * of such models, so a failing list cannot loop; sign-in and a restart
   * allow a new try. A failure is one log line and the window stays.
   */
  private learnSelectedWindows(): void {
    if (!this.started || !this.deps.config) return;
    const providerIds = new Set<ProviderInstanceId>();
    for (const [, entries] of modelSelectionEntries(
      this.deps.config.get().modelSelection,
    ))
      for (const entry of entries) providerIds.add(entry.providerId);
    for (const id of providerIds) {
      const instance = this.getInstance(id);
      if (!instance.ok) continue;
      const definition = this.requireDefinition(instance.value.type);
      if (!definition.discoverModels) continue;
      const wanted = this.modelsNeedingWindows(instance.value).filter(
        (modelId) => !this.cachedModel(instance.value, modelId),
      );
      if (wanted.length === 0) continue;
      const attempt = {
        type: instance.value.type,
        signature: this.settingsSignature(instance.value.settings),
        wanted: JSON.stringify(wanted.sort()),
      };
      const attempted = this.learnAttempted.get(id);
      if (
        attempted?.type === attempt.type &&
        attempted.signature === attempt.signature &&
        attempted.wanted === attempt.wanted
      )
        continue;
      this.learnAttempted.set(id, attempt);
      void this.discover(id, definition, instance.value, attempt.signature)
        .then((result) => {
          if (!result.ok)
            this.deps.logger.info(
              { providerId: id, code: result.code },
              'Could not list provider models in the background; their windows stay unknown',
            );
        })
        .catch(() => undefined);
    }
  }

  /** Selected models of this provider with no window learned this run. */
  private modelsNeedingWindows(instance: ProviderInstance): string[] {
    const selected = new Set(
      modelSelectionEntries(this.requireConfig().get().modelSelection).flatMap(
        ([, entries]) =>
          entries
            .filter((entry) => entry.providerId === instance.id)
            .map((entry) => entry.modelId),
      ),
    );
    return [...selected].filter((modelId) => {
      const source = contextSizeSourceOf(
        this.metadataLayers(
          instance,
          modelId,
          this.cachedModel(instance, modelId),
        ),
      );
      return source === undefined || source === 'saved';
    });
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.voices.close();
    this.modelValidation.close();
    this.authorizations.close();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.modelCache.clear();
    this.servedWindows.clear();
    this.pendingDiscovery.clear();
    this.learnAttempted.clear();
    // A list that arrives from now on is not stored, so this waits for all.
    await this.deps.modelWindows?.flush();
    this.deps.logger.info('Provider registry stopped');
  }

  async validateModel(
    input: ModelValidationInput,
    signal?: AbortSignal,
  ): Promise<ModelValidationResult> {
    if (!this.started)
      return modelValidationResult(
        'unverified',
        'cancelled',
        'The provider registry is not running.',
      );
    if (!['chat', 'memory', 'compaction', 'consult'].includes(input.purpose))
      return modelValidationResult(
        'unsupported',
        'unsupported_operation',
        'Live validation is only available for language-generation selections.',
        'Voice, image, audio, and instinct capabilities require purpose-specific checks.',
      );
    try {
      let instance: ProviderInstance;
      if ('id' in input.provider) {
        const result = this.getInstance(input.provider.id);
        if (!result.ok)
          return modelValidationResult(
            'invalid',
            'provider_not_found',
            'The selected provider is unavailable.',
            'Select an existing provider.',
          );
        instance = result.value;
      } else {
        instance = {
          id: 'model-validation-draft',
          type: input.provider.type,
          settings: this.requireConfig().resolveEnvironment(
            parseProviderSettings(input.provider.type, input.provider.settings),
          ),
        };
      }
      const definition = this.requireDefinition(instance.type);
      const createLanguageModel = definition.createLanguageModel;
      if (!createLanguageModel)
        return modelValidationResult(
          'unsupported',
          'unsupported_operation',
          'This provider does not support language generation.',
        );
      const metadata = this.resolveModelMetadata(instance, input.modelId);
      if (
        metadata?.kind &&
        metadata.kind !== 'language' &&
        metadata.kind !== 'unknown'
      )
        return modelValidationResult(
          'invalid',
          'invalid_configuration',
          'This model is not a language-generation model.',
          'Choose a language model for this selection.',
        );
      const signature = this.settingsSignature(instance.settings);
      const context = this.contextFor(definition, instance);
      return await this.modelValidation.run(
        () => createLanguageModel(instance, input.modelId, context),
        input,
        signal,
        () => {
          if (!this.started) return false;
          if (!('id' in input.provider)) return true;
          const current = this.getInstance(input.provider.id);
          return (
            current.ok &&
            current.value.type === instance.type &&
            this.settingsSignature(current.value.settings) === signature
          );
        },
      );
    } catch {
      return modelValidationResult(
        'invalid',
        'invalid_configuration',
        'Provider settings could not be resolved.',
        'Check required settings and environment variables.',
      );
    }
  }

  listProviderTypes(): readonly ProviderTypeInfo[] {
    return [...this.definitions.values()]
      .map((definition) => ({
        type: definition.type,
        ...providerMetadata(definition),
        settingsSchema: getProviderSettingsJsonSchema(definition.type),
      }))
      .sort((left, right) => left.displayName.localeCompare(right.displayName));
  }

  serializeSettings(
    type: ProviderType,
    settings: ProviderSettings,
  ): SerializedProviderSettings {
    if (!this.definitions.has(type))
      throw new Error(`Unknown provider type '${type}'`);
    const validated = parseProviderSettings(type, settings);
    return Object.fromEntries(
      Object.entries(validated).map(([key, value]) => [
        key,
        isProviderSecretSetting(type, key)
          ? {
              configured:
                (typeof value === 'string' && value.length > 0) ||
                (isRecord(value) && Object.keys(value).length > 0),
            }
          : structuredClone(value),
      ]),
    );
  }

  listInstances({
    includeSecrets = false,
  }: {
    includeSecrets?: boolean;
  } = {}): readonly ProviderInstanceInfo[] {
    const config = this.requireConfig();
    return Object.entries(config.get().providers)
      .map(([id, instance]) => {
        const info = this.instanceInfo({ id, ...instance });
        return includeSecrets
          ? {
              ...info,
              settings: structuredClone(
                parseProviderSettings(
                  instance.type,
                  config.resolveEnvironment(instance.settings),
                ),
              ),
              knownModels: structuredClone(instance.knownModels ?? {}),
            }
          : info;
      })
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async preflightCreate(
    type: ProviderType,
    input: unknown,
  ): Promise<ProviderOperationResult<ProviderSettings>> {
    this.assertStarted();
    const definition = this.definitions.get(type);
    if (!definition)
      return failure(
        'invalid_configuration',
        `Unknown provider type '${type}'`,
      );
    const validated = validateSettings(type, input);
    if (!validated.ok) return validated;
    const preflight = definition.preflightCreate;
    const checked = preflight
      ? await this.runHook((signal) => preflight(validated.value, signal))
      : success(undefined);
    return checked.ok ? success(validated.value) : checked;
  }

  addInstance(
    instance: ProviderInstance,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>> {
    return this.mutateExclusive(() => this.addInstanceNow(instance));
  }

  private async addInstanceNow(
    instance: ProviderInstance,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>> {
    const config = this.requireConfig();
    if (config.get().providers[instance.id])
      return failure('conflict', `Provider '${instance.id}' already exists`);
    const definition = this.definitions.get(instance.type);
    if (!definition)
      return failure(
        'invalid_configuration',
        `Unknown provider type '${instance.type}'`,
      );
    const preflight = await this.preflightCreate(
      instance.type,
      instance.settings,
    );
    if (!preflight.ok) return preflight;
    const stored: ProviderInstance = { ...instance, settings: preflight.value };
    try {
      // A reused id must never inherit an earlier instance's sign-in.
      await this.forgetAuthorization(stored.id);
      await config.writeProviderInstance(stored.id, withoutId(stored));
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
    return success(this.instanceInfo(stored));
  }

  updateInstance(
    id: ProviderInstanceId,
    patch: ProviderInstancePatch,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>> {
    return this.mutateExclusive(() => this.updateInstanceNow(id, patch));
  }

  private async updateInstanceNow(
    id: ProviderInstanceId,
    patch: ProviderInstancePatch,
  ): Promise<ProviderOperationResult<ProviderInstanceInfo>> {
    const config = this.requireConfig();
    const currentConfig = config.get().providers[id];
    if (!currentConfig) return failure('not_found', `Unknown provider '${id}'`);
    const current: ProviderInstance = { id, ...currentConfig };
    const definition = this.definitions.get(current.type);
    if (!definition)
      return failure(
        'invalid_configuration',
        `Unknown provider type '${current.type}'`,
      );
    let settings = current.settings;
    // A rename alone must not re-run settings validation or preflight hooks.
    if (patch.settings !== undefined || patch.displayName === undefined) {
      const validated = validateSettings(
        current.type,
        applySettingsPatch(
          settingsForModeSwitch(current, patch.settings),
          patch.settings,
        ),
      );
      if (!validated.ok) return validated;
      const preflight = definition.preflightCreate;
      const checked = preflight
        ? await this.runHook((signal) => preflight(validated.value, signal))
        : success(undefined);
      if (!checked.ok) return checked;
      settings = validated.value;
    }
    const updated = withDisplayName(
      { ...current, settings },
      patch.displayName,
    );
    try {
      // Forget first: a failed config write then leaves the instance signed
      // out rather than its credential bound to settings it was not issued for.
      const unbound = credentialUnbound(
        definition,
        current.settings,
        updated.settings,
      );
      if (unbound) await this.forgetAuthorization(id);
      await config.writeProviderInstance(id, withoutId(updated));
      // Discards a sign-in started against the old settings during the write.
      if (unbound) await this.forgetAuthorization(id);
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
    return success(this.instanceInfo(updated));
  }

  removeInstance(id: ProviderInstanceId): Promise<ProviderOperationResult> {
    return this.mutateExclusive(() => this.removeInstanceNow(id));
  }

  private async removeInstanceNow(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult> {
    const config = this.requireConfig();
    const currentConfig = config.get().providers[id];
    if (!currentConfig) return failure('not_found', `Unknown provider '${id}'`);
    if (isProviderReferenced(config.get().modelSelection, id)) {
      return failure(
        'referential_integrity',
        `Provider '${id}' is referenced by model selection`,
        'Remove this provider from every model-selection purpose first.',
      );
    }
    const instance: ProviderInstance = { id, ...currentConfig };
    const definition = this.definitions.get(instance.type);
    if (!definition)
      return failure(
        'invalid_configuration',
        `Unknown provider type '${instance.type}'`,
      );
    try {
      // Credentials go first so a failure cannot orphan a bearer token.
      await this.forgetAuthorization(id);
      await config.deleteProviderInstance(id);
      // Discards a sign-in started while the delete was in flight.
      await this.forgetAuthorization(id);
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
    return success(undefined);
  }

  /**
   * Not serialized with config mutations, so a slow device-code request
   * cannot block sign-out or removal. Mutations that unbind a credential
   * forget again after their config write to discard sign-ins that started
   * while the write was in flight.
   */
  async startAuthorization(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult<ProviderAuthorizationStarted>> {
    const resolved = this.resolveAuthorization(id);
    if (!resolved.ok) return resolved;
    const { instance, authorization } = resolved.value;
    if (this.credentials.record(id)?.status === 'authorized')
      return failure(
        'conflict',
        `Provider '${id}' is already signed in`,
        'Sign out first to sign in with a different account.',
      );
    return this.authorizations.start(instance, authorization);
  }

  async cancelAuthorization(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult> {
    const resolved = this.resolveAuthorization(id);
    if (!resolved.ok) return resolved;
    if (!this.authorizations.cancel(id))
      return failure('not_found', `Provider '${id}' has no pending sign-in`);
    return success(undefined);
  }

  signOut(id: ProviderInstanceId): Promise<ProviderOperationResult> {
    return this.mutateExclusive(async () => {
      const resolved = this.resolveAuthorization(id);
      if (!resolved.ok) return resolved;
      try {
        await this.forgetAuthorization(id);
      } catch (error) {
        return failure('internal_error', sanitizedError(error));
      }
      return success(undefined);
    });
  }

  private resolveAuthorization(
    id: ProviderInstanceId,
  ): ProviderOperationResult<{
    instance: ProviderInstance;
    authorization: ProviderAuthorization;
  }> {
    const instance = this.getInstance(id);
    if (!instance.ok) return instance;
    const authorization = this.requireDefinition(
      instance.value.type,
    ).authorization;
    if (!authorization?.isRequired(instance.value.settings))
      return failure(
        'unsupported_operation',
        `Provider '${id}' does not use interactive authorization`,
      );
    return success({ instance: instance.value, authorization });
  }

  private async forgetAuthorization(id: ProviderInstanceId): Promise<void> {
    this.authorizations.cancel(id);
    await this.credentials.delete(id);
    this.modelCache.delete(id);
    this.pendingDiscovery.delete(id);
  }

  /** Credential access and discovery snapshot for the current settings. */
  private contextFor(
    definition: ProviderDefinition,
    instance: ProviderInstance,
  ): ProviderContext | undefined {
    const authorization = definition.authorization;
    const credentials = authorization?.isRequired(instance.settings)
      ? this.credentials.contextFor(instance, authorization)
      : {
          credential: async () => undefined,
          invalidate: async () => undefined,
        };
    const cached = this.modelCache.get(instance.id);
    const models =
      cached?.signature === this.settingsSignature(instance.settings)
        ? cached.models
        : undefined;
    return {
      ...credentials,
      discoveredModel: (modelId) =>
        models?.find((model) => model.modelId === modelId),
    };
  }

  private authorizationInfo(
    definition: ProviderDefinition,
    instance: ProviderInstance,
  ): ProviderAuthorizationInfo | undefined {
    const authorization = definition.authorization;
    if (!authorization?.isRequired(instance.settings)) return undefined;
    const attempt = this.authorizations.status(instance.id);
    if (attempt?.state === 'pending')
      return {
        method: authorization.method,
        status: 'pending',
        pending: { id: attempt.id, expiresAt: attempt.expiresAt },
      };
    const record = this.credentials.record(instance.id);
    if (record?.status === 'authorized' && record.credential)
      return {
        method: authorization.method,
        status: 'authorized',
        ...(record.credential.accountId && {
          accountId: record.credential.accountId,
        }),
      };
    if (record?.status === 'revoked')
      return {
        method: authorization.method,
        status: 'revoked',
        ...(record.failure && { message: record.failure.message }),
      };
    if (attempt)
      return {
        method: authorization.method,
        status: attempt.state,
        ...(attempt.message && { message: attempt.message }),
      };
    return { method: authorization.method, status: 'required' };
  }

  addKnownModel(
    id: ProviderInstanceId,
    modelId: string,
    definition: ModelDefinition,
  ): Promise<ProviderOperationResult> {
    return this.mutateExclusive(() =>
      this.writeKnownModel(id, modelId, definition, 'create'),
    );
  }

  updateKnownModel(
    id: ProviderInstanceId,
    modelId: string,
    patch: Partial<ModelDefinition>,
  ): Promise<ProviderOperationResult> {
    return this.mutateExclusive(() =>
      this.updateKnownModelNow(id, modelId, patch),
    );
  }

  private async updateKnownModelNow(
    id: ProviderInstanceId,
    modelId: string,
    patch: Partial<ModelDefinition>,
  ): Promise<ProviderOperationResult> {
    const current =
      this.requireConfig().get().providers[id]?.knownModels?.[modelId];
    if (!current)
      return failure(
        'invalid_configuration',
        `Unknown known model '${modelId}'`,
      );
    return this.writeKnownModel(
      id,
      modelId,
      { ...current, ...patch },
      'update',
    );
  }

  removeKnownModel(
    id: ProviderInstanceId,
    modelId: string,
  ): Promise<ProviderOperationResult> {
    return this.mutateExclusive(() => this.removeKnownModelNow(id, modelId));
  }

  private async removeKnownModelNow(
    id: ProviderInstanceId,
    modelId: string,
  ): Promise<ProviderOperationResult> {
    const config = this.requireConfig();
    const provider = config.get().providers[id];
    if (!provider) return failure('not_found', `Unknown provider '${id}'`);
    if (!provider.knownModels?.[modelId])
      return failure(
        'invalid_configuration',
        `Unknown known model '${modelId}'`,
      );
    const knownModels = { ...provider.knownModels };
    delete knownModels[modelId];
    try {
      await config.writeProviderInstance(id, {
        ...provider,
        knownModels:
          Object.keys(knownModels).length > 0 ? knownModels : undefined,
      });
      this.modelCache.delete(id);
      return success(undefined);
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
  }

  updateModelSelection(
    patch: Partial<ModelSelection>,
  ): Promise<ProviderOperationResult<ModelSelectionUpdate>> {
    return this.mutateExclusive(() => this.updateModelSelectionNow(patch));
  }

  private async updateModelSelectionNow(
    patch: Partial<ModelSelection>,
  ): Promise<ProviderOperationResult<ModelSelectionUpdate>> {
    const config = this.requireConfig();
    const current = config.get();
    const merged: ModelSelection = {
      chat: patch.chat ?? current.modelSelection.chat,
      compaction: patch.compaction ?? current.modelSelection.compaction,
      memory: patch.memory ?? current.modelSelection.memory,
      imageVision: patch.imageVision ?? current.modelSelection.imageVision,
      audioListening:
        patch.audioListening ?? current.modelSelection.audioListening,
      consult: patch.consult ?? current.modelSelection.consult,
      instincts: patch.instincts ?? current.modelSelection.instincts,
      voice: patch.voice ?? current.modelSelection.voice,
    };
    if (!modelSelectionSchema.safeParse(merged).success)
      return failure('invalid_configuration', 'Invalid model selection');
    const changed: ModelSelection = {
      chat: patch.chat ?? [],
      compaction: patch.compaction ?? [],
      memory: patch.memory ?? [],
      imageVision: patch.imageVision ?? [],
      audioListening: patch.audioListening ?? [],
      consult: patch.consult ?? [],
      instincts: patch.instincts ?? [],
      voice: patch.voice ?? { sts: [] },
    };
    const warnings: ModelSelectionWarning[] = [];
    for (const [purpose, entries] of modelSelectionEntries(changed)) {
      const previousEntries =
        modelSelectionEntries(current.modelSelection).find(
          ([currentPurpose]) => currentPurpose === purpose,
        )?.[1] ?? [];
      const identities = new Set<string>();
      for (const entry of entries) {
        const api =
          purpose === 'instincts'
            ? ((entry as InstinctModelSelectionEntry).api ?? 'generation')
            : 'generation';
        const identity = JSON.stringify([entry.providerId, entry.modelId, api]);
        if (identities.has(identity))
          return failure(
            'invalid_configuration',
            `Duplicate model selection for '${purpose}'`,
          );
        identities.add(identity);
        const provider = current.providers[entry.providerId];
        if (!provider) {
          return failure(
            'referential_integrity',
            `Model selection '${purpose}' references unknown provider '${entry.providerId}'`,
          );
        }
        const instance = this.getInstance(entry.providerId);
        if (!instance.ok) return instance;
        const knownModel = provider.knownModels?.[entry.modelId];
        const definition = this.requireDefinition(provider.type);
        const maintainedMetadata = definition.resolveModelMetadata?.(
          entry.modelId,
          instance.value.settings,
        );
        const cached = this.modelCache.get(entry.providerId);
        const discovered =
          cached?.signature === this.settingsSignature(instance.value.settings)
            ? cached.models.find((model) => model.modelId === entry.modelId)
            : undefined;
        const alreadySelected = previousEntries.some(
          (previous) =>
            previous.providerId === entry.providerId &&
            previous.modelId === entry.modelId,
        );
        if (
          !alreadySelected &&
          !knownModel &&
          !hasTrustedModelMetadata(maintainedMetadata, discovered)
        ) {
          warnings.push({
            modelId: entry.modelId,
            message: `Capabilities for model '${entry.modelId}' could not be determined from provider discovery or the static catalog. Add it to knownModels to confirm its capabilities.`,
          });
        }
        if (
          purpose === 'voice.sts' &&
          'voiceId' in entry &&
          entry.voiceId !== undefined
        ) {
          if (
            typeof entry.voiceId !== 'string' ||
            !entry.voiceId ||
            entry.voiceId.trim() !== entry.voiceId
          )
            return failure(
              'invalid_configuration',
              'Voice ID must be a nonempty string without surrounding whitespace',
            );
          const unchangedVoice = current.modelSelection.voice.sts.some(
            (previous) =>
              previous.providerId === entry.providerId &&
              previous.modelId === entry.modelId &&
              previous.voiceId === entry.voiceId,
          );
          const gatewayGeminiLive =
            provider.type === 'klex-cloud' &&
            resolveKlexCloudProtocol(provider.settings, entry.modelId) ===
              'gemini-live';
          // Google's voice catalog needs a Google key, which a Klex Cloud
          // token cannot list with, so Google validates the voice at setup.
          if (gatewayGeminiLive && !isGeminiVoiceId(entry.voiceId))
            return failure(
              'invalid_configuration',
              'Voice is not supported by this model',
            );
          if (!unchangedVoice && !gatewayGeminiLive) {
            const catalog = await this.listVoices(
              entry.providerId,
              entry.modelId,
            );
            if (!catalog.ok) return catalog;
            if (
              !catalog.value.voices.some(
                (voice) => voice.voiceId === entry.voiceId,
              )
            )
              return failure(
                'invalid_configuration',
                'Voice is not supported by this model',
              );
          }
        }
        if (
          purpose === 'instincts' && api === 'evaluation'
            ? !definition.createEvaluationModel
            : !definition.createLanguageModel
        ) {
          return failure(
            'invalid_configuration',
            `Provider '${provider.type}' does not support ${api}`,
          );
        }
        const effective = this.resolveModel(entry);
        const voiceCapability = voiceCapabilityForPurpose(purpose);
        if (voiceCapability) {
          if (effective.capabilities.voice?.[voiceCapability] !== true) {
            return failure(
              'invalid_configuration',
              `Model '${entry.modelId}' does not declare voice.${voiceCapability} capability`,
            );
          }
          if (
            voiceCapability === 'sts' &&
            provider.type !== 'openai' &&
            provider.type !== 'google-gemini' &&
            provider.type !== 'klex-cloud'
          ) {
            return failure(
              'invalid_configuration',
              `Realtime speech requires an 'openai', 'google-gemini' or 'klex-cloud' provider, received '${provider.type}'`,
            );
          }
          if (
            voiceCapability === 'sts' &&
            provider.type === 'klex-cloud' &&
            !['openai-live', 'gemini-live'].includes(
              resolveKlexCloudProtocol(provider.settings, entry.modelId),
            )
          ) {
            return failure(
              'invalid_configuration',
              `Klex Cloud realtime speech requires a model on the 'openai-live' or 'gemini-live' protocol, received '${entry.modelId}'`,
            );
          }
        } else if (
          purpose === 'imageVision' &&
          effective.inputCapabilities.image === undefined
        ) {
          return failure(
            'invalid_configuration',
            `Model '${entry.modelId}' does not declare image input capability`,
          );
        } else if (
          purpose === 'audioListening' &&
          effective.inputCapabilities.audio === undefined
        ) {
          return failure(
            'invalid_configuration',
            `Model '${entry.modelId}' does not declare audio input capability`,
          );
        } else if (
          effective.kind &&
          effective.kind !== 'language' &&
          effective.kind !== 'unknown' &&
          !(
            purpose === 'instincts' &&
            api === 'evaluation' &&
            effective.kind === 'evaluation'
          )
        ) {
          return failure(
            'invalid_configuration',
            `Model '${entry.modelId}' has kind '${effective.kind}' and cannot be used for '${purpose}'`,
          );
        }
      }
    }
    try {
      await config.writeModelSelection(merged);
      return success({ selection: merged, warnings });
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
  }

  async listModels(
    id: ProviderInstanceId,
    refresh = false,
  ): Promise<ProviderOperationResult<readonly ResolvedProviderModel[]>> {
    const instance = this.getInstance(id);
    if (!instance.ok) return instance;
    const definition = this.requireDefinition(instance.value.type);
    const manual = Object.entries(instance.value.knownModels ?? {}).map(
      ([modelId, model]) => ({ modelId, ...model }),
    );
    const enrich = (model: ProviderModel): ProviderModel => {
      const { catalog, authoritative } = this.metadataLayers(
        instance.value,
        model.modelId,
        undefined,
      );
      return mergeProviderModels(catalog, model, authoritative) ?? model;
    };
    // The list shows the window resolveModel would use, from the same layers.
    const withSource = <T extends ProviderModel>(
      model: T,
      discovered: ProviderModel | undefined,
    ): T & { contextSizeSource: ContextSizeSource } => {
      const { contextSize: _merged, ...rest } = model;
      const window = contextWindowOf(
        this.metadataLayers(instance.value, model.modelId, discovered),
      );
      return {
        ...(rest as T),
        ...(window && { contextSize: window.contextSize }),
        contextSizeSource: window?.source ?? 'default',
      };
    };
    if (!definition.discoverModels) {
      return success(
        manual.map((model) =>
          withSource(
            {
              ...enrich(model),
              provenance: [
                ...(enrich(model).provenance ?? []),
                { source: 'user' as const },
              ],
              source: 'manual' as const,
            },
            undefined,
          ),
        ),
      );
    }
    const signature = this.settingsSignature(instance.value.settings);
    const cached = this.modelCache.get(id);
    let discovered =
      !refresh && cached?.signature === signature
        ? success(cached.models)
        : undefined;
    if (!discovered)
      discovered = await this.discover(
        id,
        definition,
        instance.value,
        signature,
      );
    if (!discovered.ok && cached?.signature === signature)
      discovered = success(cached.models);
    if (!discovered.ok) return discovered;
    const discoveredById = new Map(
      discovered.value.map((model) => [model.modelId, model]),
    );
    const merged = new Map<
      string,
      Omit<ResolvedProviderModel, 'contextSizeSource'>
    >(
      discovered.value.map((model) => {
        const enriched = enrich(withValidContextSize(model) ?? model);
        return [
          model.modelId,
          {
            ...enriched,
            provenance: [
              ...(enriched.provenance ?? []),
              { source: 'discovered' as const },
            ],
            source: 'discovered' as const,
          },
        ];
      }),
    );
    for (const model of manual) {
      const existing = merged.get(model.modelId);
      const combined = mergeProviderModels(existing, enrich(model));
      merged.set(model.modelId, {
        ...combined,
        modelId: model.modelId,
        provenance: [
          ...(combined?.provenance ?? []),
          { source: 'user' as const },
        ],
        source: existing ? 'merged' : 'manual',
      });
    }
    return success(
      [...merged.values()]
        .map((model) => withSource(model, discoveredById.get(model.modelId)))
        .sort((left, right) => left.modelId.localeCompare(right.modelId)),
    );
  }

  resolveRealtimeProvider(): ResolvedRealtimeProvider | undefined {
    this.assertStarted();
    const config = this.requireConfig();
    const resolved = config.resolveRealtimeProvider();
    if (!resolved) return undefined;
    // Config picks the first valid voice.sts reference. Repeat that validity
    // check here so duplicate model IDs cannot reselect a stale provider.
    const reference = config.get().modelSelection.voice.sts.find((entry) => {
      if (entry.modelId !== resolved.config.modelId) return false;
      try {
        config.resolveModel(entry);
        return true;
      } catch {
        return false;
      }
    });
    if (!reference) return undefined;
    const model = this.resolveModel(reference);
    if (model.capabilities.voice?.sts !== true)
      throw new Error(
        `Model '${reference.modelId}' does not declare voice.sts capability`,
      );
    // Registry metadata wins: it merges maintained, discovered and
    // user-declared model info on top of the persisted configuration.
    return {
      ...resolved,
      model: {
        modelId: model.modelId,
        ...(model.displayName !== undefined && {
          displayName: model.displayName,
        }),
        contextSize: model.contextSize,
        inputCapabilities: model.inputCapabilities,
      },
    };
  }

  async listVoices(
    id: string,
    modelId: string,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<ProviderOperationResult<ProviderVoiceList>> {
    const instance = this.getInstance(id);
    if (!instance.ok) return instance;
    const definition = this.requireDefinition(instance.value.type);
    if (!definition.listVoices) return success({ voices: [] });
    const signature = this.settingsSignature(instance.value.settings);
    return this.voices.list(
      id,
      signature,
      modelId,
      refresh,
      (abort) => definition.listVoices!(instance.value, modelId, abort),
      signal,
    );
  }

  async testConnection(
    id: ProviderInstanceId,
  ): Promise<ProviderOperationResult<ProviderConnectionResult>> {
    const instance = this.getInstance(id);
    if (!instance.ok) return instance;
    const definition = this.requireDefinition(instance.value.type);
    const context = this.contextFor(definition, instance.value);
    return this.runHook((signal) =>
      definition.testConnection(instance.value, signal, context),
    );
  }

  getLanguageModel(reference: ModelSelectionEntry): LanguageModelV4 {
    this.assertStarted();
    const resolved = this.resolveModel(reference);
    const instance = this.getInstance(reference.providerId);
    if (!instance.ok) throw new Error(instance.message);
    const definition = this.requireDefinition(instance.value.type);
    if (!definition.createLanguageModel)
      throw new Error(
        `Provider '${instance.value.type}' does not support generation`,
      );
    if (resolved.kind === 'evaluation')
      throw new Error('Evaluation-only model cannot generate chat messages');
    return withRemoteInputMapping(
      definition.createLanguageModel(
        instance.value,
        reference.modelId,
        this.contextFor(definition, instance.value),
      ),
      instance.value.type,
    );
  }

  resolveInstinctCandidates(
    entries: readonly InstinctModelSelectionEntry[],
  ): readonly InstinctModelCandidate[] {
    this.assertStarted();
    const snapshot = this.requireConfig().getRuntime();
    return entries.map((reference): InstinctModelCandidate => {
      const entry = structuredClone(reference);
      try {
        const provider = snapshot.providers[entry.providerId];
        if (!provider) throw new Error('Configured provider does not exist');
        const instance: ProviderInstance = {
          id: entry.providerId,
          ...provider,
        };
        const definition = this.requireDefinition(provider.type);
        const kind = this.resolveModelMetadata(instance, entry.modelId)?.kind;
        if (
          kind &&
          kind !== 'unknown' &&
          kind !== 'language' &&
          !(entry.api === 'evaluation' && kind === 'evaluation')
        )
          throw new Error('Model kind does not support the selected API');
        if (entry.api === 'evaluation') {
          if (!definition.createEvaluationModel)
            throw new Error('Provider does not support evaluation');
          const model = definition.createEvaluationModel(
            instance,
            entry.modelId,
            this.contextFor(definition, instance),
          );
          return {
            status: 'ready',
            entry,
            providerType: provider.type,
            api: 'evaluation',
            model,
          };
        }
        if (!definition.createLanguageModel)
          throw new Error('Provider does not support generation');
        return {
          status: 'ready',
          entry,
          providerType: provider.type,
          api: 'generation',
          model: withRemoteInputMapping(
            definition.createLanguageModel(
              instance,
              entry.modelId,
              this.contextFor(definition, instance),
            ),
            provider.type,
          ),
        };
      } catch {
        // Factory failures can contain credentials. Keep diagnostics bounded and non-secret.
        return {
          status: 'unavailable',
          entry,
        };
      }
    });
  }

  resolveEffort(
    reference: ModelSelectionEntry,
    intent: EffortIntent,
    options?: { maxOutputTokens?: number },
  ): EffortResolution {
    this.assertStarted();
    const resolved = this.resolveModel(reference);
    const instance = this.getInstance(reference.providerId);
    if (!instance.ok) throw new Error(instance.message);
    const cached = this.modelCache.get(instance.value.id);
    const discovered =
      cached?.signature === this.settingsSignature(instance.value.settings) &&
      Date.now() - cached.fetchedAt < 300_000
        ? cached.models.find((model) => model.modelId === reference.modelId)
            ?.effort
        : undefined;
    const identity = {
      providerId: resolved.providerId,
      providerType: resolved.providerType,
      modelId: resolved.modelId,
    };
    return resolveEffort({
      identity,
      intent,
      maxOutputTokens: options?.maxOutputTokens,
      capability:
        discovered ??
        this.requireDefinition(instance.value.type).resolveEffortCapability?.(
          instance.value,
          reference.modelId,
        ) ??
        (instance.value.settings.baseUrl
          ? {
              kind: 'unknown',
              reason: 'Custom endpoint requires its own capability evidence',
            }
          : reviewedEffortCapability(identity)),
      providerOptions: resolved.providerOptions as
        | Record<string, JSONObject>
        | undefined,
    });
  }

  resolveModel(reference: ModelSelectionEntry): ResolvedModelConfig {
    this.assertStarted();
    const config = this.requireConfig();
    const base = config.resolveModel(reference);
    const instance = this.getInstance(reference.providerId);
    if (!instance.ok) throw new Error(instance.message);
    const layers = this.metadataLayers(
      instance.value,
      reference.modelId,
      this.cachedModel(instance.value, reference.modelId),
    );
    const metadata = mergeMetadataLayers(layers);
    const window = contextWindowOf(layers);
    let contextSize = window?.contextSize ?? base.contextSize;
    let contextSizeSource = window?.source ?? base.contextSizeSource;
    const served = this.servedWindow(instance.value, reference.modelId);
    if (
      served?.contextSize !== undefined &&
      (contextSizeSource === 'default' || served.contextSize < contextSize)
    ) {
      contextSize = served.contextSize;
      contextSizeSource = 'served';
    }
    const { contextSizeRemediation, silentlyTruncatesInput } =
      this.requireDefinition(instance.value.type);
    if (
      contextSizeSource === 'default' &&
      config.get().defaultContextSize === undefined &&
      isSelectedForText(config.get().modelSelection, reference)
    )
      this.reportGuessedContextSize(reference, base.contextSize);
    else this.resolveGuessedContextSize(reference);
    return {
      ...base,
      ...(metadata?.kind && { kind: metadata.kind }),
      ...(metadata?.displayName && { displayName: metadata.displayName }),
      contextSize,
      contextSizeSource,
      ...(served?.maxContextSize !== undefined && {
        maxContextSize: served.maxContextSize,
      }),
      ...(contextSizeRemediation !== undefined && { contextSizeRemediation }),
      ...(silentlyTruncatesInput && { silentlyTruncatesInput }),
      capabilities: metadata?.capabilities ?? base.capabilities,
      inputCapabilities:
        metadata?.capabilities?.input ?? base.inputCapabilities,
    };
  }

  async refreshServedContextSize(
    reference: ModelSelectionEntry,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.started) return;
    const instance = this.getInstance(reference.providerId);
    if (!instance.ok) return;
    const hook = this.requireDefinition(
      instance.value.type,
    ).resolveServedContextSize;
    if (!hook) return;
    const key = servedWindowKey(reference.providerId, reference.modelId);
    const snapshot: ModelListSnapshot = {
      type: instance.value.type,
      signature: this.settingsSignature(instance.value.settings),
    };
    const cached = this.servedWindows.get(key);
    if (
      cached?.type === snapshot.type &&
      cached.signature === snapshot.signature &&
      Date.now() - cached.checkedAt < SERVED_WINDOW_TTL_MS
    )
      return;
    const pending = this.pendingServedWindows.get(key);
    if (pending) return pending;
    const refresh = this.runHook(
      async (hookSignal) => {
        const served = await hook(
          instance.value,
          reference.modelId,
          signal ? AbortSignal.any([hookSignal, signal]) : hookSignal,
        );
        return success(served);
      },
      { timeoutMs: SERVED_WINDOW_TIMEOUT_MS },
    ).then((result) => {
      const served = result.ok ? result.value : undefined;
      // Only a window read from the server is a check. After a busy, slow,
      // stopped or cancelled one the last window stays and the next step asks.
      if (!isValidContextSize(served?.contextSize)) return;
      this.servedWindows.set(key, {
        ...snapshot,
        contextSize: served.contextSize,
        ...(isValidContextSize(served.maxContextSize) && {
          maxContextSize: served.maxContextSize,
        }),
        checkedAt: Date.now(),
      });
    });
    this.pendingServedWindows.set(key, refresh);
    try {
      await refresh;
    } finally {
      this.pendingServedWindows.delete(key);
    }
  }

  /** The served window last read for this provider snapshot, if any. */
  private servedWindow(
    instance: ProviderInstance,
    modelId: string,
  ): Partial<ServedContextSize> | undefined {
    const served = this.servedWindows.get(
      servedWindowKey(instance.id, modelId),
    );
    return served?.type === instance.type &&
      served.signature === this.settingsSignature(instance.settings)
      ? served
      : undefined;
  }

  /**
   * Tells the bot owner, once per model, that its window is a guess: in the
   * log and as a bot issue. Chat users never see it.
   */
  private reportGuessedContextSize(
    reference: ModelSelectionEntry,
    contextSize: number,
  ): void {
    const scope = guessedWindowScope(reference);
    if (this.guessedWindows.has(scope)) return;
    this.guessedWindows.set(scope, reference);
    const context = {
      providerId: reference.providerId,
      modelId: reference.modelId,
      contextSize,
    };
    this.deps.logger.warn(
      context,
      `Context window of '${reference.modelId}' is unknown; using a guess of ${contextSize} tokens`,
    );
    this.deps.issues?.report({
      kind: 'model_window_unknown',
      severity: 'degraded',
      component: 'provider-registry',
      scope,
      detail: `Klex does not know the context window of '${reference.modelId}' on provider '${reference.providerId}' and uses a guess of ${contextSize} tokens. If the real window is smaller, set contextSize on the model, or set defaultContextSize for this bot.`,
      context,
    });
  }

  /** A model no longer selected stops being the owner's concern. */
  private resolveUnselectedGuesses(): void {
    if (!this.started || !this.deps.config) return;
    const selection = this.deps.config.get().modelSelection;
    for (const reference of [...this.guessedWindows.values()])
      if (!isSelectedForText(selection, reference))
        this.resolveGuessedContextSize(reference);
  }

  private resolveGuessedContextSize(reference: ModelSelectionEntry): void {
    const scope = guessedWindowScope(reference);
    if (!this.guessedWindows.delete(scope)) return;
    this.deps.issues?.resolve(scope);
  }

  /** Resolve metadata against the caller's provider snapshot, including cache freshness. */
  private resolveModelMetadata(instance: ProviderInstance, modelId: string) {
    return mergeMetadataLayers(
      this.metadataLayers(
        instance,
        modelId,
        this.cachedModel(instance, modelId),
      ),
    );
  }

  /**
   * Every metadata source for one model, kept apart so the caller can tell
   * which one supplied the window. Provider-supplied windows go through
   * {@link withValidContextSize}; the user's window is checked by the config
   * schema.
   */
  private metadataLayers(
    instance: ProviderInstance,
    modelId: string,
    discovered: ProviderModel | undefined,
  ): MetadataLayers {
    const definition = this.requireDefinition(instance.type);
    const user = instance.knownModels?.[modelId];
    const saved = this.deps.modelWindows?.get(
      this.endpointKey(instance),
      modelId,
    );
    return {
      catalog: withValidContextSize({
        modelId,
        ...definition.resolveModelMetadata?.(modelId, instance.settings),
      }),
      saved: saved === undefined ? undefined : { modelId, contextSize: saved },
      discovered: withValidContextSize(discovered),
      user: user ? { modelId, ...user } : undefined,
      authoritative: withValidContextSize(
        authoritativeModel(definition, modelId, instance.settings),
      ),
    };
  }

  /**
   * Names the endpoint a window was learned from, the same across restarts:
   * provider type, id and every non-secret setting. A new API key keeps the
   * windows; a new base URL, region or resource does not.
   */
  private endpointKey(instance: ProviderInstance): string {
    const endpoint = Object.entries(instance.settings)
      .filter(([key]) => !isProviderSecretSetting(instance.type, key))
      .sort(([left], [right]) => left.localeCompare(right));
    return createHash('sha256')
      .update(JSON.stringify([instance.type, instance.id, endpoint]))
      .digest('hex');
  }

  private cachedModel(
    instance: ProviderInstance,
    modelId: string,
  ): ProviderModel | undefined {
    const cached = this.modelCache.get(instance.id);
    return cached?.signature === this.settingsSignature(instance.settings)
      ? cached.models.find((model) => model.modelId === modelId)
      : undefined;
  }

  resolveModelInfo(reference: ModelSelectionEntry): ModelInfo {
    return modelInfo(this.resolveModel(reference));
  }

  private async writeKnownModel(
    id: ProviderInstanceId,
    modelId: string,
    definition: ModelDefinition,
    mode: 'create' | 'update',
  ): Promise<ProviderOperationResult> {
    const config = this.requireConfig();
    const provider = config.get().providers[id];
    if (!provider) return failure('not_found', `Unknown provider '${id}'`);
    const exists = provider.knownModels?.[modelId] !== undefined;
    if (mode === 'create' && exists)
      return failure('conflict', `Known model '${modelId}' already exists`);
    if (mode === 'update' && !exists)
      return failure(
        'invalid_configuration',
        `Unknown known model '${modelId}'`,
      );
    try {
      await config.writeProviderInstance(id, {
        ...provider,
        knownModels: { ...provider.knownModels, [modelId]: definition },
      });
      this.modelCache.delete(id);
      return success(undefined);
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    }
  }

  private async discover(
    id: string,
    definition: ProviderDefinition,
    instance: ProviderInstance,
    signature: string,
  ): Promise<ProviderOperationResult<readonly ProviderModel[]>> {
    const snapshot: ModelListSnapshot = { type: instance.type, signature };
    const pending = this.pendingDiscovery.get(id);
    if (pending?.signature === signature && pending.type === instance.type)
      return pending.request;
    const { discoverModels } = definition;
    if (!discoverModels)
      return failure(
        'internal_error',
        'Provider does not support model discovery',
      );
    const context = this.contextFor(definition, instance);
    const request: Promise<ProviderModelDiscoveryResult> = this.runHook(
      (signal) => discoverModels(instance, signal, context),
    );
    this.pendingDiscovery.set(id, { ...snapshot, request });
    try {
      let result = await request;
      const cached = this.modelCache.get(id);
      if (result.ok && result.partial && cached?.signature === signature) {
        result = {
          ...result,
          value: [
            ...new Map(
              [...cached.models, ...result.value].map((model) => [
                model.modelId,
                model,
              ]),
            ).values(),
          ],
        };
      }
      if (result.ok && this.isCurrentModelList(id, snapshot)) {
        this.modelCache.set(id, {
          ...snapshot,
          models: result.value,
          fetchedAt: Date.now(),
        });
        void this.deps.modelWindows?.record(
          this.endpointKey(instance),
          instance.type,
          result.value,
        );
        while (this.modelCache.size > 128) {
          const oldest = this.modelCache.keys().next().value;
          if (oldest === undefined) break;
          this.modelCache.delete(oldest);
        }
      }
      return result;
    } finally {
      if (this.pendingDiscovery.get(id)?.request === request)
        this.pendingDiscovery.delete(id);
    }
  }

  private requireDefinition(type: ProviderType): ProviderDefinition {
    const definition = this.definitions.get(type);
    if (!definition) throw new Error(`Unknown provider type '${type}'`);
    return definition;
  }

  private getInstance(id: string): ProviderOperationResult<ProviderInstance> {
    const value = this.requireConfig().getRuntime().providers[id];
    if (!value) return failure('not_found', `Unknown provider '${id}'`);
    if (!this.definitions.has(value.type))
      return failure(
        'invalid_configuration',
        `Unknown provider type '${value.type}'`,
      );
    return success({ id, ...value });
  }

  private instanceInfo(instance: ProviderInstance): ProviderInstanceInfo {
    const definition = this.requireDefinition(instance.type);
    const removeBlocked = isProviderReferenced(
      this.requireConfig().get().modelSelection,
      instance.id,
    );
    const authorization = this.authorizationInfo(definition, instance);
    return {
      id: instance.id,
      type: instance.type,
      ...(instance.displayName !== undefined && {
        displayName: instance.displayName,
      }),
      settings: this.serializeSettings(instance.type, instance.settings),
      metadata: providerMetadata(definition),
      ...(authorization && { authorization }),
      operations: {
        update: { available: true },
        remove: removeBlocked
          ? {
              available: false,
              code: 'referential_integrity',
              message: `Provider '${instance.id}' is referenced by model selection`,
              remediation:
                'Remove this provider from every model-selection purpose first.',
            }
          : { available: true },
      },
    };
  }

  private settingsSignature(settings: ProviderSettings): string {
    const serialized = JSON.stringify(
      Object.entries(settings).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    );
    return createHash('sha256')
      .update(this.signatureSalt)
      .update(serialized)
      .digest('hex');
  }

  private async runHook<T>(
    operation: (
      signal: AbortSignal,
    ) => Promise<ProviderOperationResult<T> | undefined>,
    options?: { timeoutMs?: number },
  ): Promise<ProviderOperationResult<T>> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      options?.timeoutMs ?? 10_000,
    );
    timeout.unref?.();
    try {
      const result = await operation(controller.signal);
      return (
        result ?? failure('internal_error', 'Provider hook is unavailable')
      );
    } catch (error) {
      return failure('internal_error', sanitizedError(error));
    } finally {
      clearTimeout(timeout);
    }
  }

  private mutateExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const update = this.mutationQueue.then(operation);
    this.mutationQueue = update.then(
      () => undefined,
      () => undefined,
    );
    return update;
  }

  private requireConfig(): Config {
    this.assertStarted();
    if (!this.deps.config)
      throw new Error('Provider registry has no config dependency');
    return this.deps.config;
  }

  private assertStarted(): void {
    if (!this.started)
      throw new Error('Provider registry has not been started');
  }
}

/**
 * A patch that changes `authMode` drops current settings the target mode does
 * not accept, such as defaults of the previous mode. Shared settings carry
 * over and the patch itself is never filtered, so its mistakes still fail.
 */
function settingsForModeSwitch(
  current: ProviderInstance,
  patch: ProviderSettingsPatch | undefined,
): ProviderSettings {
  const authMode = patch?.authMode;
  if (authMode === undefined || authMode === current.settings.authMode)
    return current.settings;
  const keys = providerSettingKeysForAuthMode(current.type, authMode);
  if (!keys) return current.settings;
  return Object.fromEntries(
    Object.entries(current.settings).filter(([key]) => keys.has(key)),
  );
}

function applySettingsPatch(
  current: ProviderSettings,
  patch: ProviderSettingsPatch | undefined,
): ProviderSettings {
  return mergePatch(current, patch ?? {});
}

function mergePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else if (isMergeObject(value)) {
      merged[key] = mergePatch(
        isMergeObject(merged[key]) ? merged[key] : {},
        value,
      );
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function isMergeObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSettings(
  type: ProviderType,
  input: unknown,
): ProviderOperationResult<ProviderSettings> {
  try {
    return success(parseProviderSettings(type, input));
  } catch (error) {
    return failure('invalid_configuration', settingsErrorMessage(error));
  }
}

// Zod issue messages name paths and expected shapes, never input values, so
// they are safe to return even when the rejected settings contain secrets.
function settingsErrorMessage(error: unknown): string {
  if (!(error instanceof z.ZodError) || error.issues.length === 0)
    return sanitizedError(error);
  const issues = error.issues
    .slice(0, 3)
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.map(String).join('.')}: ${issue.message}`
        : issue.message,
    );
  return `Invalid provider settings: ${issues.join('; ')}`;
}

/** A served window is read again after this long. */
const SERVED_WINDOW_TTL_MS = 15_000;
/**
 * Long enough for a server to load the model, which the next request would
 * wait for anyway.
 */
const SERVED_WINDOW_TIMEOUT_MS = 120_000;

/** Selected for a purpose that sends text requests, where a window matters. */
function isSelectedForText(
  selection: ModelSelection,
  reference: ModelSelectionEntry,
): boolean {
  return modelSelectionEntries(selection).some(
    ([purpose, entries]) =>
      purpose !== 'voice.sts' &&
      entries.some(
        (entry) =>
          entry.providerId === reference.providerId &&
          entry.modelId === reference.modelId,
      ),
  );
}

function guessedWindowScope(reference: ModelSelectionEntry): string {
  return `model-window:${reference.providerId}/${reference.modelId}`;
}

function servedWindowKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

/** Which provider snapshot a model list was fetched with. */
interface ModelListSnapshot {
  type: ProviderType;
  signature: string;
}

interface MetadataLayers {
  catalog: ProviderModel | undefined;
  saved: ProviderModel | undefined;
  discovered: ProviderModel | undefined;
  user: ProviderModel | undefined;
  authoritative: ProviderModel | undefined;
}

/** Lowest layer first: a later layer overrides an earlier one. */
function mergeMetadataLayers(
  layers: MetadataLayers,
): ProviderModel | undefined {
  return mergeProviderModels(
    layers.catalog,
    layers.saved,
    layers.discovered,
    layers.user,
    layers.authoritative,
  );
}

/** Highest layer first, the reverse of {@link mergeMetadataLayers}. */
const CONTEXT_SIZE_SOURCES = [
  ['authoritative', 'catalog'],
  ['user', 'user'],
  ['discovered', 'discovered'],
  ['saved', 'saved'],
  ['catalog', 'catalog'],
] as const satisfies readonly (readonly [
  keyof MetadataLayers,
  ContextSizeSource,
])[];

/** The highest layer's window and where it came from, if any layer has one. */
function contextWindowOf(
  layers: MetadataLayers,
): { contextSize: number; source: ContextSizeSource } | undefined {
  for (const [layer, source] of CONTEXT_SIZE_SOURCES) {
    const contextSize = layers[layer]?.contextSize;
    if (contextSize !== undefined) return { contextSize, source };
  }
  return undefined;
}

function contextSizeSourceOf(
  layers: MetadataLayers,
): ContextSizeSource | undefined {
  return contextWindowOf(layers)?.source;
}

function authoritativeModel(
  definition: ProviderDefinition,
  modelId: string,
  settings: Readonly<Record<string, unknown>>,
): ProviderModel | undefined {
  const metadata = definition.resolveAuthoritativeModelMetadata?.(
    modelId,
    settings,
  );
  return metadata && { modelId, ...metadata };
}

function hasTrustedModelMetadata(
  maintained: Omit<ProviderModel, 'modelId'> | undefined,
  discovered: ProviderModel | undefined,
): boolean {
  return (
    discovered !== undefined ||
    maintained?.capabilities !== undefined ||
    maintained?.provenance?.some(
      ({ source }) =>
        source === 'provider-exact' || source === 'shared-catalog',
    ) === true
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function success<T>(value: T): ProviderOperationResult<T> {
  return { ok: true, code: 'available', value };
}

/** Whether a settings change invalidates a stored interactive credential. */
function credentialUnbound(
  definition: ProviderDefinition,
  before: ProviderSettings,
  after: ProviderSettings,
): boolean {
  const authorization = definition.authorization;
  if (!authorization?.isRequired(before)) return false;
  if (!authorization.isRequired(after)) return true;
  const scope = authorization.credentialScope;
  return scope !== undefined && scope(before) !== scope(after);
}

function failure(
  code: Exclude<ProviderErrorCode, 'available'>,
  message: string,
  remediation?: string,
): ProviderOperationFailure {
  return { ok: false, code, message, ...(remediation && { remediation }) };
}

function withDisplayName(
  instance: ProviderInstance,
  displayName: string | null | undefined,
): ProviderInstance {
  if (displayName === undefined) return instance;
  const { displayName: _previous, ...rest } = instance;
  return displayName === null ? rest : { ...rest, displayName };
}

function withoutId(instance: ProviderInstance): Omit<ProviderInstance, 'id'> {
  const { id: _id, ...stored } = instance;
  return stored;
}

function modelSelectionEntries(
  selection: ModelSelection,
): readonly (readonly [string, readonly ModelSelectionEntry[]])[] {
  return [
    ['chat', selection.chat],
    ['compaction', selection.compaction],
    ['memory', selection.memory],
    ['imageVision', selection.imageVision],
    ['audioListening', selection.audioListening],
    ['consult', selection.consult],
    ['instincts', selection.instincts],
    ['voice.sts', selection.voice.sts],
  ];
}

function voiceCapabilityForPurpose(purpose: string): 'sts' | undefined {
  if (purpose === 'voice.sts') return 'sts';
  return undefined;
}

function isProviderReferenced(
  selection: ModelSelection,
  providerId: string,
): boolean {
  return modelSelectionEntries(selection).some(([, entries]) =>
    entries.some((entry) => entry.providerId === providerId),
  );
}

function sanitizedError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return 'Provider operation timed out';
  }
  return 'Provider operation failed';
}

function providerMetadata(definition: ProviderDefinition): ProviderMetadata {
  return {
    ...definition.metadata,
    capabilities: {
      modelDiscovery: definition.discoverModels !== undefined,
      voiceDiscovery: definition.listVoices !== undefined,
      // Retained for API compatibility; samples are static website assets.
      voicePreview: false,
      connectivityTest: true,
      customModels: true,
      generation: definition.createLanguageModel !== undefined,
      evaluation: definition.createEvaluationModel !== undefined,
      interactiveAuthorization: definition.authorization !== undefined,
    },
  };
}

function validateDefinitions(
  definitions: readonly ProviderDefinition[],
): ReadonlyMap<ProviderType, ProviderDefinition> {
  const result = new Map<ProviderType, ProviderDefinition>();
  for (const definition of definitions) {
    if (!definition.type.trim()) {
      throw new Error('Provider type must not be empty');
    }
    if (result.has(definition.type)) {
      throw new Error(`Duplicate provider type '${definition.type}'`);
    }
    if (!definition.createLanguageModel && !definition.createEvaluationModel)
      throw new Error(`Provider '${definition.type}' has no inference factory`);
    validateMetadata(definition);
    result.set(definition.type, Object.freeze(definition));
  }
  return result;
}

function validateMetadata(definition: ProviderDefinition): void {
  if (definition.usageGuidance.trim().length < 40) {
    throw new Error(
      `Provider '${definition.type}' must include complete usage guidance`,
    );
  }
  const logo = definition.metadata.logoSvg;
  if (
    logo !== undefined &&
    (!logo.startsWith('<svg') || /<script|\son\w+=|javascript:/i.test(logo))
  ) {
    throw new Error(`Provider '${definition.type}' has an unsafe SVG logo`);
  }
}

export function createProviderRegistry(
  deps: ProviderRegistryDependencies,
): ProviderRegistry {
  return new ProviderRegistryModule({
    logger: deps.logging.child({
      name: 'provider-registry',
      bindings: { module: 'provider-registry' },
    }),
    definitions: deps.definitions,
    ...(deps.config && { config: deps.config }),
    ...(deps.credentials && { credentials: deps.credentials }),
    ...(deps.modelWindows && { modelWindows: deps.modelWindows }),
    ...(deps.issues && { issues: deps.issues }),
  });
}
