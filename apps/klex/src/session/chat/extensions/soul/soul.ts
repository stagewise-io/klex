import { generateText } from 'ai';
import z from 'zod';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import type { Config } from '@/config';
import {
  type ProviderModelResolver,
  resolveBackgroundGenerationOptions,
} from '@/provider-registry';
import { summarizeGenerationFailure } from '@/session-history/generation-health';

import {
  createSelf,
  parseGeneratedProfile,
  parseSelfSections,
} from '../memory/self';
import {
  type EntityStore,
  entityRevision,
  type MemoryEntity,
  SELF_ENTITY_ID,
} from '../memory/writer/entities';
import { stripSoulTags } from './document';
import {
  type SoulFailure,
  soulFailureMessages,
  soulFailureSchema,
} from './failure';
import { getSoulGenerationSystemPrompt } from './generation-system-prompt';
import { formatSoulGenerationUserMessage } from './generation-user-message';
import { readSoulState, writeSoulFailure } from './state';

/** Maximum persisted soul size, unchanged from the former writing tool. */
const MAX_SOUL_LENGTH = 10_000;
const MAX_OUTPUT_TOKENS = 8_192;
const instructionsSchema = z.string().trim().max(10_000);

function report(self: MemoryEntity | null): string | null {
  if (!self) return null;
  return (
    ['Character', 'Job']
      .flatMap((key) => {
        const facts = self.sections[key];
        return facts?.length
          ? ['## ' + key + '\n\n' + facts.map((f) => '- ' + f.text).join('\n')]
          : [];
      })
      .join('\n\n') || null
  );
}

export type SoulErrorCode =
  | 'invalid_instructions'
  | 'invalid_soul'
  | 'soul_not_found'
  | 'operation_in_progress'
  | 'soul_changed'
  | 'no_chat_models'
  | 'generation_failed'
  | 'request_cancelled';

export class SoulError extends Error {
  constructor(
    readonly code: SoulErrorCode,
    message: string,
    readonly failure?: SoulFailure,
  ) {
    super(message);
    this.name = 'SoulError';
  }
}

/** Request-scoped generation; no session, tools, or background retries. */
export interface Soul {
  get(): string | null;
  getStatus(): Promise<{ failure: SoulFailure | null }>;
  create(instructions: string, signal?: AbortSignal): Promise<string>;
  update(instructions: string, signal?: AbortSignal): Promise<string>;
  /** Saves a provided soul without a model call. */
  put(content: string): Promise<string>;
}

const SOUL_ISSUE_SCOPE = 'soul';

export interface SoulDependencies {
  logging: RootLogger;
  soulDirectory: string;
  entities: EntityStore;
  config: Pick<Config, 'getModelSelection'>;
  modelResolver: Pick<
    ProviderModelResolver,
    'getLanguageModel' | 'resolveModel' | 'resolveEffort'
  >;
  issues?: BotIssueReporter;
}

class SoulModule implements Soul {
  private writing = false;

  constructor(
    private readonly deps: Omit<SoulDependencies, 'logging'> & {
      logger: ModuleLogger;
    },
  ) {}

  get(): string | null {
    return report(this.deps.entities.get(SELF_ENTITY_ID));
  }

  async getStatus(): Promise<{ failure: SoulFailure | null }> {
    const state = await readSoulState(this.deps.soulDirectory);
    const failure = state?.payload.failure;
    // A versioned failure refers to the retired SOUL.md, never to Self.
    if (failure?.soulVersion !== undefined) return { failure: null };
    return {
      failure: failure ? soulFailureSchema.parse(failure) : null,
    };
  }

  create(instructions: string, signal?: AbortSignal): Promise<string> {
    return this.write('create', instructions, signal);
  }

  update(instructions: string, signal?: AbortSignal): Promise<string> {
    return this.write('update', instructions, signal);
  }

  async put(content: string): Promise<string> {
    const soul = stripSoulTags(content).trim();
    if (!soul || soul.length > MAX_SOUL_LENGTH || /^```/u.test(soul)) {
      throw new SoulError(
        'invalid_soul',
        'The soul must contain 1–10,000 characters and must not be a fenced code block',
      );
    }
    if (this.writing) {
      throw new SoulError(
        'operation_in_progress',
        'A soul operation is already in progress',
      );
    }
    this.writing = true;
    try {
      const sections = parseSelfSections(soul);
      if (!sections.Character.length && !sections.Job.length)
        throw new SoulError('invalid_soul', 'Provide Character or Job content');
      await this.commit(sections, this.deps.entities.get(SELF_ENTITY_ID));
      return soul;
    } finally {
      this.writing = false;
    }
  }

  /** Saves a validated soul exactly as a successful generation does. */
  private async commit(
    sections: ReturnType<typeof parseSelfSections>,
    self: MemoryEntity | null,
    signal?: AbortSignal,
  ): Promise<string> {
    const entities = this.deps.entities;
    // A failed generation or write never truncates the existing document.
    // Preserve source IDs and superseded facts for unchanged observations.
    for (const key of ['Character', 'Job'] as const) {
      const prior = self?.sections[key] ?? [];
      sections[key] = sections[key].map(
        (f) => prior.find((old) => old.text === f.text) ?? f,
      );
    }
    let saved: MemoryEntity;
    try {
      if (self)
        saved = await entities.update(
          self.id,
          {},
          Object.fromEntries(
            Object.entries(sections).filter(([, facts]) => facts.length),
          ),
          [],
          entityRevision(self),
          'admin',
          signal,
        );
      else saved = await createSelf(entities, sections, signal);
    } catch (error) {
      const latest = entities.get(SELF_ENTITY_ID);
      if (latest && (!self || entityRevision(latest) !== entityRevision(self)))
        throw new SoulError(
          'soul_changed',
          'Self changed during generation; retry the request',
        );
      throw error;
    }
    this.deps.issues?.resolve(SOUL_ISSUE_SCOPE);
    try {
      await writeSoulFailure(this.deps.soulDirectory, null);
    } catch (error) {
      this.deps.logger.warn(
        { error },
        'Soul saved but failed to clear generation failure status',
      );
    }
    return report(saved)!;
  }

  private async write(
    mode: 'create' | 'update',
    instructions: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const parsed = instructionsSchema.safeParse(instructions);
    if (!parsed.success || (mode === 'create' && !parsed.data)) {
      throw new SoulError(
        'invalid_instructions',
        mode === 'create'
          ? 'Creation instructions must contain 1–10,000 characters'
          : 'Update instructions must be a string of at most 10,000 characters; leave empty to optimize',
      );
    }
    if (this.writing) {
      throw new SoulError(
        'operation_in_progress',
        'A soul operation is already in progress',
      );
    }
    this.writing = true;
    try {
      signal?.throwIfAborted();
      const entities = this.deps.entities;
      const initial = entities.get(SELF_ENTITY_ID);
      const previous = report(initial);
      if (mode === 'update' && previous === null) {
        throw new SoulError(
          'soul_not_found',
          'No soul exists; use POST to create it',
        );
      }
      const sections = await this.generate(
        mode,
        parsed.data,
        mode === 'update' ? previous : null,
        signal,
      );
      signal?.throwIfAborted();
      // Optimization has no assignment instructions and must never rewrite Job.
      if (mode === 'update' && !parsed.data) sections.Job = [];
      // Detect external edits as well as serializing all API writers.
      const self = entities.get(SELF_ENTITY_ID);
      if (!!self !== !!initial || report(self) !== previous) {
        throw new SoulError(
          'soul_changed',
          'The soul changed during generation; retry the request',
        );
      }
      return await this.commit(sections, self, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw new SoulError(
          'request_cancelled',
          'The soul request was cancelled',
        );
      }
      throw error;
    } finally {
      this.writing = false;
    }
  }

  private async generate(
    mode: 'create' | 'update',
    instructions: string,
    previous: string | null,
    signal?: AbortSignal,
  ): Promise<NonNullable<ReturnType<typeof parseGeneratedProfile>>> {
    const models = this.deps.config.getModelSelection('chat');
    if (models.length === 0) {
      const failure: SoulFailure = {
        kind: 'soul_generation_failed',
        category: 'configuration',
        reason: 'no_chat_models',
        providerId: null,
        providerType: null,
        modelId: null,
        statusCode: null,
        message: soulFailureMessages.configuration,
      };
      await this.persistFailure(failure);
      throw new SoulError(
        'no_chat_models',
        'Configure a chat model before generating a soul',
        failure,
      );
    }
    const operation = mode === 'update' && !instructions ? 'optimize' : mode;
    const system = getSoulGenerationSystemPrompt(operation);
    const prompt = formatSoulGenerationUserMessage({
      operation,
      instructions,
      existingSoul: previous,
    });
    let failure: SoulFailure | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const entry = models[attempt % models.length]!;
      const timeout = new AbortController();
      const timer = setTimeout(
        () => timeout.abort(new Error('Soul generation timed out')),
        60_000,
      );
      const attemptSignal = AbortSignal.any([
        timeout.signal,
        ...(signal ? [signal] : []),
      ]);
      let providerType: string | undefined;
      let invalidReason: SoulFailure['reason'] | undefined;
      let resolving = true;
      try {
        const resolved = this.deps.modelResolver.resolveModel(entry);
        providerType = resolved.providerType;
        const model = this.deps.modelResolver.getLanguageModel(entry);
        const callOptions = resolveBackgroundGenerationOptions(
          this.deps.modelResolver,
          entry,
          resolved.providerOptions,
          MAX_OUTPUT_TOKENS,
        );
        resolving = false;
        const result = await abortable(
          () =>
            generateText({
              model,
              system,
              prompt,
              maxRetries: 0,
              maxOutputTokens: MAX_OUTPUT_TOKENS,
              abortSignal: attemptSignal,
              ...callOptions,
              telemetry: { isEnabled: true, functionId: `soul.${operation}` },
            }),
          attemptSignal,
        );
        const content = stripSoulTags(result.text).trim();
        const profile =
          content.length <= MAX_SOUL_LENGTH
            ? parseGeneratedProfile(content)
            : null;
        if (!profile || result.finishReason !== 'stop') {
          invalidReason =
            result.finishReason === 'length' || content.length > MAX_SOUL_LENGTH
              ? 'length'
              : !content
                ? 'empty_output'
                : 'rejected_format';
          throw new Error('Soul model returned incomplete or invalid content');
        }
        return profile;
      } catch (error) {
        signal?.throwIfAborted();
        const summary = summarizeGenerationFailure(
          error,
          { ...entry, providerType },
          timeout.signal.aborted ? 'timeout' : resolving ? 'configuration' : '',
        );
        const category = invalidReason ? 'invalid_output' : summary.category;
        failure = {
          ...summary,
          kind: 'soul_generation_failed',
          category,
          reason: invalidReason ?? 'provider_error',
          message: soulFailureMessages[category],
          statusCode:
            summary.statusCode !== null &&
            Number.isInteger(summary.statusCode) &&
            summary.statusCode >= 100 &&
            summary.statusCode <= 599
              ? summary.statusCode
              : null,
        };
        // Never log prompts, responses, or provider errors containing either.
        this.deps.logger.warn(
          {
            attempt: attempt + 1,
            ...failure,
          },
          'Soul generation attempt failed',
        );
      } finally {
        clearTimeout(timer);
      }
    }
    await this.persistFailure(failure!);
    throw new SoulError(
      'generation_failed',
      'Soul generation failed after 3 attempts',
      failure,
    );
  }

  private async persistFailure(failure: SoulFailure): Promise<void> {
    // Provider errors may echo the prompt, so only the safe summary is reported.
    this.deps.issues?.report({
      kind: 'soul_failed',
      severity: 'degraded',
      component: 'soul',
      scope: SOUL_ISSUE_SCOPE,
      category: failure.category,
      code: failure.statusCode,
      detail: failure.reason,
      context: {
        providerType: failure.providerType,
        modelId: failure.modelId,
      },
    });
    try {
      await writeSoulFailure(this.deps.soulDirectory, failure);
    } catch (error) {
      this.deps.logger.warn(
        { error },
        'Failed to persist soul generation failure status',
      );
    }
  }
}

/** Bounds even a provider that fails to settle promptly after cancellation. */
async function abortable<T>(
  run: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function createSoul(deps: SoulDependencies): Soul {
  const { logging, ...rest } = deps;
  return new SoulModule({
    ...rest,
    logger: logging.child({ name: 'soul', bindings: { module: 'soul' } }),
  });
}
