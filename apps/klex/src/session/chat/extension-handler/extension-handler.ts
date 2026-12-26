import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { context, SpanStatusCode } from '@opentelemetry/api';
import type { ModelMessage, ToolSet } from 'ai';

import type { IntrospectionScope } from '@/introspection';
import type { Usage } from '@/session/types';
import type { SkillRegistry } from '@/skills';

import { CHECKPOINT_DATA_PART_TRANSFORMERS } from '../checkpoint';
import type {
  BaseExtensionDeps,
  CheckpointAppliedEvent,
  CheckpointApplyingEvent,
  DataPartTransformers,
  Extension,
  ExtensionDeps,
  ExtensionFactory,
  GenerateTextResult,
  HistoryTransformOptions,
  InstinctClassificationRequest,
  InstinctContext,
  InstinctInput,
  PreparedHistoryPresentation,
  ProvisionalStepContext,
  ResolvedModel,
  StepCompleteEvent,
  TransformationFlags,
} from '../extensions/extension-api';
import type { ExtendedUIMessage } from '../message-types';
import { cloneHistory } from '../utils/clone-history';
import { markMessageChanged } from '../utils/message-revision';
import { tracer, withExtensionIdentifier } from '../utils/tracing';
import { extractUsage } from '../utils/usage';
import { captureHistory, sameHistory } from './history-snapshot';

/**
 * Normalizes a transformation hook return value into `{ history, flags }`.
 * Extensions can return either the history directly (shorthand) or an object
 * with history + flags.
 */
function normalizeResult<T>(
  result: T | { history: T; flags: TransformationFlags },
): { history: T; flags: TransformationFlags } {
  if (
    typeof result === 'object' &&
    result !== null &&
    'history' in result &&
    'flags' in result
  ) {
    return result as { history: T; flags: TransformationFlags };
  }
  return { history: result as T, flags: {} };
}

function mergeFlags(
  accumulated: TransformationFlags,
  incoming: TransformationFlags,
): TransformationFlags {
  return {
    hasCompacted: accumulated.hasCompacted || incoming.hasCompacted,
  };
}

/** A classification request tagged with the extension that returned it. */
export interface CollectedInstinctClassificationRequest {
  readonly extensionIdentifier: string;
  readonly request: InstinctClassificationRequest;
}

/** How one extension's `onInstinct` reaction settled. */
export interface InstinctReactionSettlement {
  readonly extensionIdentifier: string;
  /**
   * `aborted`: the context signal fired before the hook settled. The hook
   * may still be running; its preparation is sealed by the caller.
   */
  readonly status: 'fulfilled' | 'rejected' | 'aborted';
}

export interface ExtensionHandler {
  prepareHistoryPresentation(
    history: readonly ExtendedUIMessage[],
    signal?: AbortSignal,
  ): Promise<PreparedHistoryPresentation>;

  /** All instantiated extensions. */
  readonly extensions: readonly Extension[];

  /** Let extensions update canonical history and skip the step. */
  shouldRunStep(history: ExtendedUIMessage[]): boolean;

  /**
   * True when at least one extension defines `getInstinctClassificationRequest` or
   * `onInstinct`. Without participants the step skips instinct entirely.
   */
  hasInstinctParticipants: () => boolean;

  /**
   * Call `getInstinctClassificationRequest` on every extension that defines it, in
   * factory order. Each receives its own structured clone of the input. A
   * throw is logged and treated as `null`. Requests are not validated here.
   */
  collectInstinctClassificationRequests: (
    input: InstinctInput,
  ) => CollectedInstinctClassificationRequest[];

  /**
   * Run `onInstinct` on every extension that defines it, **in parallel**.
   * `createContext` builds each extension's context (own clone, own
   * preparation, own signal). Each hook is raced against its context
   * signal, so a hook that ignores the signal cannot hold the step past the
   * deadline. Errors are logged per extension and never propagate.
   */
  runInstinctReactions: (
    createContext: (extensionIdentifier: string) => InstinctContext,
    onSettled?: (
      extensionIdentifier: string,
      status: InstinctReactionSettlement['status'],
    ) => void,
  ) => Promise<InstinctReactionSettlement[]>;

  /**
   * Run `onStepStart` across all extensions **in parallel** via
   * `Promise.allSettled`. The step waits for all hooks to settle
   * before proceeding.
   *
   * This is a fire-and-observe lifecycle notification — hooks cannot
   * influence what the model sees or cancel the step. Errors from
   * individual extensions are caught, logged, and do not break other
   * hooks.
   */
  runStepStartHooks: () => Promise<void>;

  runIdleHooks(history?: ExtendedUIMessage[]): void;

  /**
   * Call `onStart` on all extensions that define it, sequentially in
   * factory order. Used during session startup to initialize owned
   * resources (workers, connections, etc.).
   *
   * If a hook throws, startup aborts immediately and the error
   * propagates to the caller.
   */
  start: () => Promise<void>;

  /**
   * Call `onClose` on all extensions that define it, sequentially in
   * reverse factory order (LIFO). Used during session shutdown to
   * release owned resources.
   *
   * Errors are caught and logged per-extension — cleanup is best-effort
   * and one extension's failure does not prevent others from closing.
   */
  close: () => Promise<void>;

  /**
   * Collect and merge `getTools(model)` return values from all extensions
   * that define the method. Called per step after the model has been
   * resolved, so extensions can make model-aware decisions about which
   * tools to expose. The merged `ToolSet` is passed to the generation
   * runner.
   *
   * Throws if two extensions provide a tool with the same name —
   * tool names must be unique across all extensions.
   */
  getTools: (model: ResolvedModel) => ToolSet;

  /**
   * Collect `getSystemPromptPart()` return values from all extensions
   * that define the method. Called once per step at the beginning of
   * the step. Parts are returned in factory order. Empty/whitespace-only
   * strings are filtered out.
   */
  getSystemPromptParts: () => string[];

  /** Stage and atomically replace extension-owned annotations before cloning. */
  prepareHistoryAnnotations: (
    history: ExtendedUIMessage[],
    model: ResolvedModel,
    signal?: AbortSignal,
    options?: { commit: boolean },
  ) => Promise<void>;

  /**
   * Collect provisional context parts for one generation attempt. Providers
   * receive isolated history clones and run sequentially in factory order.
   * This method only aggregates parts; it does not persist them. The step
   * appends the combined parts as a synthetic user message, then retains that
   * message after a successful non-fallback result or removes it after failure,
   * fallback, fatal error, or a thrown preparation/generation error.
   *
   * Throws before returning if any provider fails, allowing the step to avoid
   * partially mutating canonical history.
   */
  getProvisionalStepContext: (
    history: readonly ExtendedUIMessage[],
    model: ResolvedModel,
  ) => Promise<ProvisionalStepContext>;

  /**
   * Run `historyTransformer` across all extensions in order.
   * Each extension receives the output history of the previous one.
   * Flags from all extensions are merged (OR semantics).
   *
   * If an extension's transformer throws, the error is caught, logged
   * with the extension identifier, and re-thrown — the caller (step)
   * must catch it and abort the step. No subsequent transformers run.
   */
  runHistoryTransformers: (
    history: ExtendedUIMessage[],
    model: ResolvedModel,
    options?: HistoryTransformOptions,
  ) => Promise<{ history: ExtendedUIMessage[]; flags: TransformationFlags }>;

  /**
   * Run `contextTransformer` across all extensions in order.
   * Each extension receives the output history of the previous one.
   * Flags from all extensions are merged (OR semantics).
   *
   * If an extension's transformer throws, the error is caught, logged
   * with the extension identifier, and re-thrown — the caller (step)
   * must catch it and abort the step. No subsequent transformers run.
   */
  runContextTransformers: (
    history: ModelMessage[],
    model: ResolvedModel,
  ) => Promise<{ history: ModelMessage[]; flags: TransformationFlags }>;

  /**
   * Collect and merge all `dataPartTransformers` from all extensions on top
   * of core-owned transformers (the checkpoint summary). Throws if two
   * sources register a transformer for the same data part type — only one
   * converter per type is allowed.
   */
  getDataPartTransformers: () => DataPartTransformers;
  /** Registered data-part keys owned by one extension (duplicate keys throw). */
  getOwnedDataPartKeys: (extensionIdentifier: string) => ReadonlySet<string>;

  /**
   * Run `onStepComplete` across all extensions **in parallel** via
   * `Promise.allSettled`. The step waits for all hooks to settle
   * before continuing.
   *
   * Each extension receives a structured clone of the
   * {@link StepCompleteEvent}. Errors from individual extensions are
   * caught, logged, and do not break the step — one extension's hook
   * failure does not affect others.
   */
  runStepCompleteHooks: (event: StepCompleteEvent) => Promise<void>;

  /**
   * Collect `getCheckpointCarry(dropped)` parts sequentially in factory
   * order. Each extension receives its own structured clone. Throws (after
   * logging) if any extension fails, so the caller can abort the apply.
   */
  collectCheckpointCarry: (
    dropped: readonly ExtendedUIMessage[],
  ) => Promise<ExtendedUIMessage['parts']>;

  /**
   * Run `onCheckpointApplying` sequentially in factory order. Returns
   * `defer: true` if any hook deferred or threw (throws are logged). All
   * hooks run even after a deferral so each can prepare for the trim.
   */
  runCheckpointApplyingHooks: (
    event: CheckpointApplyingEvent,
  ) => Promise<{ defer: boolean }>;

  /** Run `onCheckpointApplied` after a committed trim; failures are logged. */
  runCheckpointAppliedHooks: (event: CheckpointAppliedEvent) => Promise<void>;
}

export interface ExtensionHandlerDependencies {
  factories: ExtensionFactory[];
  extensionDeps: BaseExtensionDeps;
  /** Root data directory of the agent. */
  dataDirectory: string;
  /**
   * Agent-wide skill registry. Required when a factory declares a
   * `skillNamespace`.
   */
  skillRegistry?: SkillRegistry;
  /** ID of the session that owns these extensions. */
  sessionId: string;
  /** Introspection scope for registering extension state. */
  introspectionScope: IntrospectionScope;
  /**
   * Called after an extension's `generateText` call succeeds, with the
   * extracted usage data. Used by the session to track per-extension
   * token consumption separately from chat usage.
   */
  onExtensionUsage?: (identifier: string, usage: Usage) => void;
}

class ExtensionHandlerModule implements ExtensionHandler {
  readonly extensions: readonly Extension[];

  private readonly extensionDeps: BaseExtensionDeps;
  /** Maps each extension instance to its factory identifier for logging. */
  private readonly identifiersByExtension: Map<Extension, string>;

  /** Pristine copy of the last annotated window; never handed to extensions. */
  private annotationSnapshot: readonly ExtendedUIMessage[] = [];

  /** Maps each extension identifier to its factory-declared display name. */
  private readonly displayNamesByIdentifier: Map<string, string | undefined>;

  /** Extensions whose cleanup completed, including startup rollback. */
  private readonly closedExtensions = new Set<Extension>();

  constructor(deps: {
    factories: ExtensionFactory[];
    extensionDeps: BaseExtensionDeps;
    dataDirectory: string;
    skillRegistry?: SkillRegistry;
    sessionId: string;
    introspectionScope: IntrospectionScope;
    onExtensionUsage?: (identifier: string, usage: Usage) => void;
  }) {
    this.extensionDeps = deps.extensionDeps;

    // Enforce identifier uniqueness before instantiating anything.
    const seen = new Set<string>();
    for (const factory of deps.factories) {
      if (seen.has(factory.identifier)) {
        throw new Error(
          `Duplicate extension identifier: "${factory.identifier}" — extension identifiers must be unique.`,
        );
      }
      seen.add(factory.identifier);
      if (factory.skillNamespace !== undefined) {
        if (!deps.skillRegistry) {
          throw new Error(
            `Extension "${factory.identifier}" declares skill namespace "${factory.skillNamespace}" but no skill registry is available.`,
          );
        }
        deps.skillRegistry.claimNamespace(
          factory.identifier,
          factory.skillNamespace,
        );
      }
    }

    const baseGenerateText = deps.extensionDeps.generateText;
    const onExtensionUsage = deps.onExtensionUsage;

    this.identifiersByExtension = new Map();
    this.displayNamesByIdentifier = new Map();

    this.extensions = deps.factories.map((factory) => {
      const scopedDeps: ExtensionDeps = {
        ...deps.extensionDeps,
        extensionIdentifier: factory.identifier,
        createChildSession: (options) =>
          deps.extensionDeps.createChildSession({
            ...options,
            extensionIdentifier: factory.identifier,
          }),
        getDataDir: (global = false) =>
          global
            ? join(deps.dataDirectory, 'extensions', factory.identifier)
            : join(
                deps.dataDirectory,
                'sessions',
                deps.sessionId,
                'extensions',
                factory.identifier,
              ),
        skills:
          factory.skillNamespace !== undefined && deps.skillRegistry
            ? deps.skillRegistry.forNamespace(factory.skillNamespace)
            : null,
        // Wrap generateText to set the extension identifier in the OTel
        // context (used for trace attribution as gen_ai.agent.name =
        // "extension:{identifier}") and to track per-extension token usage
        // on success.
        makeDecision: (args) => {
          const ctx = withExtensionIdentifier(
            context.active(),
            factory.identifier,
          );
          // The session accounts every settled decision attempt, including fallbacks.
          return context.with(ctx, () =>
            deps.extensionDeps.makeDecision(args, factory.identifier),
          );
        },
        generateText: async (args) => {
          const ctx = withExtensionIdentifier(
            context.active(),
            factory.identifier,
          );
          const result: GenerateTextResult = await context.with(ctx, () =>
            baseGenerateText(args),
          );
          if (result.success && onExtensionUsage) {
            onExtensionUsage(factory.identifier, extractUsage(result.usage));
          }
          return result;
        },
      };

      const ext = factory.create(scopedDeps);
      this.identifiersByExtension.set(ext, factory.identifier);
      this.displayNamesByIdentifier.set(
        factory.identifier,
        factory.displayName,
      );

      // Register extension state in the introspection tree if it
      // implements introspect(). The closure captures `ext` so that
      // `this` binding is preserved when introspect() is called lazily.
      if (ext.introspect) {
        deps.introspectionScope
          .child(factory.identifier)
          .introspect(() => ext.introspect!() as object | null);
      }

      return ext;
    });
  }

  shouldRunStep(history: ExtendedUIMessage[]): boolean {
    let shouldRun = true;
    for (const ext of this.extensions) {
      // Do not short-circuit: later hooks may need to clean up history even
      // when an earlier extension already requested a skip.
      if (ext.shouldRunStep?.(history) === false) shouldRun = false;
    }
    return shouldRun;
  }

  hasInstinctParticipants(): boolean {
    return this.extensions.some(
      (ext) =>
        !this.closedExtensions.has(ext) &&
        (ext.getInstinctClassificationRequest !== undefined ||
          ext.onInstinct !== undefined),
    );
  }

  collectInstinctClassificationRequests(
    input: InstinctInput,
  ): CollectedInstinctClassificationRequest[] {
    const collected: CollectedInstinctClassificationRequest[] = [];
    for (const ext of this.extensions) {
      if (
        !ext.getInstinctClassificationRequest ||
        this.closedExtensions.has(ext)
      ) {
        continue;
      }
      const extensionIdentifier = this.identifiersByExtension.get(ext)!;
      try {
        const request = ext.getInstinctClassificationRequest(
          structuredClone(input),
        );
        if (request) collected.push({ extensionIdentifier, request });
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier },
          'Extension getInstinctClassificationRequest failed',
        );
      }
    }
    return collected;
  }

  async runInstinctReactions(
    createContext: (extensionIdentifier: string) => InstinctContext,
    onSettled?: (
      extensionIdentifier: string,
      status: InstinctReactionSettlement['status'],
    ) => void,
  ): Promise<InstinctReactionSettlement[]> {
    const extensions = this.extensions.filter(
      (ext) => ext.onInstinct && !this.closedExtensions.has(ext),
    );
    if (extensions.length === 0) return [];

    return Promise.all(
      extensions.map(async (ext): Promise<InstinctReactionSettlement> => {
        const extensionIdentifier = this.identifiersByExtension.get(ext)!;
        let signal: AbortSignal | undefined;
        let onAbort: (() => void) | undefined;
        let status: InstinctReactionSettlement['status'] = 'rejected';
        try {
          const ctx = createContext(extensionIdentifier);
          signal = ctx.signal;
          if (signal.aborted) {
            status = 'aborted';
            return { extensionIdentifier, status };
          }
          const aborted = new Promise<'aborted'>((resolve) => {
            onAbort = () => resolve('aborted');
            signal!.addEventListener('abort', onAbort, { once: true });
          });
          status = await tracer.startActiveSpan(
            'step.instinct.reaction',
            { attributes: { 'klex.extension.id': extensionIdentifier } },
            async (span) => {
              // Start inside the span's context. Promise.race observes late
              // rejections, but the span tracks only the work core waits for.
              const hook = Promise.resolve().then(async () => {
                await ext.onInstinct!(ctx);
                return 'fulfilled' as const;
              });
              hook.catch((error: unknown) => {
                if (signal?.aborted) {
                  this.extensionDeps.logger.debug(
                    { error, extensionIdentifier },
                    'Extension onInstinct rejected after abort',
                  );
                }
              });
              try {
                const settled = await Promise.race([hook, aborted]);
                span.setAttribute(
                  'klex.outcome',
                  settled === 'fulfilled' ? 'success' : 'aborted',
                );
                if (settled === 'fulfilled')
                  span.setStatus({ code: SpanStatusCode.OK });
                return settled;
              } catch (error) {
                span.setAttribute('klex.outcome', 'error');
                span.recordException(error as Error);
                span.setStatus({ code: SpanStatusCode.ERROR });
                throw error;
              } finally {
                span.end();
              }
            },
          );
          return { extensionIdentifier, status };
        } catch (error) {
          this.extensionDeps.logger.error(
            { error, extensionIdentifier },
            'Extension onInstinct hook failed',
          );
          return { extensionIdentifier, status: 'rejected' };
        } finally {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          onSettled?.(extensionIdentifier, status);
        }
      }),
    );
  }

  runIdleHooks(history: ExtendedUIMessage[] = []): void {
    for (const ext of this.extensions) {
      try {
        const parts = ext.onIdle?.(structuredClone(history));
        const latest = history.at(-1);
        if (parts?.length && latest) {
          const owned = this.getOwnedDataPartKeys(
            this.identifiersByExtension.get(ext)!,
          );
          if (
            parts.some(
              (part) =>
                !part.type.startsWith('data-') ||
                !owned.has(part.type.slice(5)),
            )
          )
            throw new Error('Invalid idle annotation');
          const keys = new Set(parts.map((part) => part.type));
          latest.parts = [
            ...latest.parts.filter((part) => !keys.has(part.type)),
            ...structuredClone(parts),
          ];
          markMessageChanged(latest);
        }
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension onIdle hook failed',
        );
      }
    }
  }

  async runStepStartHooks(): Promise<void> {
    const extensions = this.extensions.filter((ext) => ext.onStepStart);

    if (extensions.length === 0) return;

    const results = await Promise.allSettled(
      extensions.map(async (ext) => ext.onStepStart!()),
    );

    for (let i = 0; i < results.length; i++) {
      const settled = results[i]!;
      if (settled.status === 'rejected') {
        this.extensionDeps.logger.error(
          {
            error: settled.reason,
            extensionIdentifier: this.identifiersByExtension.get(
              extensions[i]!,
            ),
          },
          'Extension onStepStart hook failed',
        );
      }
    }
  }

  async start(): Promise<void> {
    const attempted: Extension[] = [];
    try {
      for (const ext of this.extensions) {
        if (!ext.onStart) continue;
        attempted.push(ext);
        await ext.onStart();
      }
    } catch (error) {
      // Include the failing extension: onStart may have acquired resources
      // before throwing. Roll back every attempted start in reverse order.
      for (const ext of attempted.toReversed()) {
        if (!ext.onClose) continue;
        try {
          await ext.onClose();
          this.closedExtensions.add(ext);
        } catch (closeError) {
          this.extensionDeps.logger.error(
            {
              error: closeError,
              extensionIdentifier: this.identifiersByExtension.get(ext),
            },
            'Extension startup rollback failed',
          );
        }
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    // Close in reverse factory order (LIFO) — mirrors resource cleanup.
    for (let i = this.extensions.length - 1; i >= 0; i--) {
      const ext = this.extensions[i]!;
      if (!ext.onClose || this.closedExtensions.has(ext)) continue;
      try {
        await ext.onClose();
        this.closedExtensions.add(ext);
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension onClose hook failed',
        );
      }
    }
  }

  getTools(model: ResolvedModel): ToolSet {
    const merged: Record<string, ToolSet[keyof ToolSet]> = {};

    for (const ext of this.extensions) {
      if (!ext.getTools) continue;
      const tools = ext.getTools(model);

      for (const [name, tool] of Object.entries(tools)) {
        if (merged[name]) {
          throw new Error(
            `Duplicate tool name "${name}" — tool names must be unique across all extensions.`,
          );
        }
        merged[name] = tool;
      }
    }

    return merged as ToolSet;
  }

  getSystemPromptParts(): string[] {
    const parts: string[] = [];

    for (const ext of this.extensions) {
      if (!ext.getSystemPromptPart) continue;
      try {
        const part = ext.getSystemPromptPart();
        if (part.trim().length > 0) {
          parts.push(part);
        }
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension getSystemPromptPart failed',
        );
      }
    }

    return parts;
  }

  async getProvisionalStepContext(
    history: readonly ExtendedUIMessage[],
    model: ResolvedModel,
  ): Promise<ProvisionalStepContext> {
    const parts: ExtendedUIMessage['parts'] = [];

    for (const ext of this.extensions) {
      if (!ext.getProvisionalStepContext) continue;
      try {
        const result = await ext.getProvisionalStepContext(
          cloneHistory(history),
          model,
        );
        parts.push(...result.parts);
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension provisional step context failed',
        );
        throw error;
      }
    }

    return { parts };
  }

  async prepareHistoryAnnotations(
    history: ExtendedUIMessage[],
    model: ResolvedModel,
    signal?: AbortSignal,
    options: { commit: boolean } = { commit: true },
  ): Promise<void> {
    const providers = this.extensions.filter(
      (ext) => ext.prepareHistoryAnnotations,
    );
    if (!providers.length) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const snapshot = captureHistory(history, this.annotationSnapshot);
      this.annotationSnapshot = snapshot;
      const staged: ExtendedUIMessage['parts'] = [];
      const commits: (() => void)[] = [];
      const keys = new Set<string>();
      for (const ext of providers) {
        const owner = this.identifiersByExtension.get(ext)!;
        // One provider's failure must not block every step: skip its
        // annotations and leave its state uncommitted so the next step retries.
        let parts: ExtendedUIMessage['parts'];
        try {
          parts = await ext.prepareHistoryAnnotations!(
            cloneHistory(snapshot),
            model,
            signal,
          );
          const owned = this.getOwnedDataPartKeys(owner);
          const types = new Set<string>();
          for (const part of parts) {
            if (
              !part.type.startsWith('data-') ||
              !owned.has(part.type.slice(5)) ||
              types.has(part.type)
            ) {
              throw new Error(
                `Invalid or duplicate history annotation: ${part.type}`,
              );
            }
            types.add(part.type);
          }
        } catch (error) {
          signal?.throwIfAborted();
          this.extensionDeps.logger.error(
            { error, extensionIdentifier: owner },
            'Extension history annotation preparation failed; skipping its annotations',
          );
          continue;
        }
        commits.push(() => ext.onHistoryAnnotationsCommitted?.(parts));
        for (const part of parts) {
          keys.add(part.type);
          staged.push(part);
        }
      }
      signal?.throwIfAborted();
      if (!sameHistory(history, snapshot)) continue;
      if (!staged.length) return;
      let latest = history.at(-1);
      if (!latest) {
        latest = { id: randomUUID(), role: 'user', parts: [] };
        history.push(latest);
      }
      latest.parts = [
        ...latest.parts.filter((part) => !keys.has(part.type)),
        ...structuredClone(staged),
      ];
      markMessageChanged(latest);
      if (options.commit) for (const commit of commits) commit();
      return;
    }
    throw new Error('History changed repeatedly during annotation preparation');
  }

  async prepareHistoryPresentation(
    history: readonly ExtendedUIMessage[],
    signal?: AbortSignal,
  ): Promise<PreparedHistoryPresentation> {
    let current = structuredClone([...history]);
    const providers: NonNullable<
      PreparedHistoryPresentation['recoveryTools']
    >[] = [];
    for (const extension of this.extensions) {
      signal?.throwIfAborted();
      if (!extension.prepareHistoryPresentation) continue;
      const occurrences = current.map((message) => ({
        id: message.id,
        parts: message.parts.length,
      }));
      const result = await extension.prepareHistoryPresentation(
        current,
        signal,
      );
      if (
        result.history.length !== occurrences.length ||
        result.history.some(
          (message, index) =>
            message.id !== occurrences[index]!.id ||
            message.parts.length !== occurrences[index]!.parts,
        )
      ) {
        throw new Error(
          'Presentation preparation must preserve event occurrences',
        );
      }
      current = result.history;
      if (result.recoveryTools) providers.push(result.recoveryTools);
    }
    signal?.throwIfAborted();
    return {
      history: current,
      recoveryTools: (ids) => {
        const tools: ToolSet = {};
        for (const provider of providers) {
          for (const [name, tool] of Object.entries(provider(ids))) {
            if (Object.hasOwn(tools, name))
              throw new Error(`Duplicate recovery tool: ${name}`);
            tools[name] = tool;
          }
        }
        return tools;
      },
    };
  }

  async runHistoryTransformers(
    history: ExtendedUIMessage[],
    model: ResolvedModel,
    options: HistoryTransformOptions = { purpose: 'inference' },
  ): Promise<{ history: ExtendedUIMessage[]; flags: TransformationFlags }> {
    let currentHistory = history;
    let flags: TransformationFlags = {};

    for (const ext of this.extensions) {
      if (!ext.historyTransformer) continue;
      try {
        const result = await ext.historyTransformer(
          currentHistory,
          model,
          options,
        );
        const normalized = normalizeResult(result);
        currentHistory = normalized.history;
        flags = mergeFlags(flags, normalized.flags);
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension historyTransformer failed — aborting transformation',
        );
        throw error;
      }
    }

    return { history: currentHistory, flags };
  }

  async runContextTransformers(
    history: ModelMessage[],
    model: ResolvedModel,
  ): Promise<{ history: ModelMessage[]; flags: TransformationFlags }> {
    let currentHistory = history;
    let flags: TransformationFlags = {};

    for (const ext of this.extensions) {
      if (!ext.contextTransformer) continue;
      try {
        const result = await ext.contextTransformer(currentHistory, model);
        const normalized = normalizeResult(result);
        currentHistory = normalized.history;
        flags = mergeFlags(flags, normalized.flags);
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension contextTransformer failed — aborting transformation',
        );
        throw error;
      }
    }

    return { history: currentHistory, flags };
  }

  getDataPartTransformers(): DataPartTransformers {
    // Core-owned parts (checkpoint headers) are rendered by core; an
    // extension registering the same key is a duplicate.
    const merged: DataPartTransformers = {
      ...CHECKPOINT_DATA_PART_TRANSFORMERS,
    };

    for (const ext of this.extensions) {
      if (!ext.dataPartTransformers) continue;

      for (const [key, transformer] of Object.entries(
        ext.dataPartTransformers,
      )) {
        if (merged[key]) {
          throw new Error(
            `Duplicate data part transformer for type "${key}" — only one converter per type is allowed.`,
          );
        }
        merged[key] = transformer;
      }
    }

    return merged;
  }

  getOwnedDataPartKeys(extensionIdentifier: string): ReadonlySet<string> {
    // Apply the same uniqueness validation as the merged registry.
    this.getDataPartTransformers();
    const extension = this.extensions.find(
      (ext) => this.identifiersByExtension.get(ext) === extensionIdentifier,
    );
    return new Set(Object.keys(extension?.dataPartTransformers ?? {}));
  }

  async runStepCompleteHooks(event: StepCompleteEvent): Promise<void> {
    const extensions = this.extensions.filter((ext) => ext.onStepComplete);

    if (extensions.length === 0) return;

    // Launch all hooks in parallel, each with its own structured clone
    // so mutations don't leak between extensions or back to the caller.
    // The async wrapper ensures synchronous throws become rejected promises
    // that Promise.allSettled can catch.
    //
    // Each hook is called on its extension instance (ext.onStepComplete!)
    // rather than extracting the method reference — this preserves the
    // `this` binding for class-based extensions that rely on instance state.
    const results = await Promise.allSettled(
      extensions.map(async (ext) =>
        ext.onStepComplete!(structuredClone(event)),
      ),
    );

    for (let i = 0; i < results.length; i++) {
      const settled = results[i]!;
      if (settled.status === 'rejected') {
        // Log the error but don't break — other hooks already ran in parallel.
        this.extensionDeps.logger.error(
          {
            error: settled.reason,
            extensionIdentifier: this.identifiersByExtension.get(
              extensions[i]!,
            ),
          },
          'Extension onStepComplete hook failed',
        );
      }
    }
  }

  async collectCheckpointCarry(
    dropped: readonly ExtendedUIMessage[],
  ): Promise<ExtendedUIMessage['parts']> {
    const parts: ExtendedUIMessage['parts'] = [];

    for (const ext of this.extensions) {
      if (!ext.getCheckpointCarry) continue;
      try {
        const carried = await ext.getCheckpointCarry(structuredClone(dropped));
        parts.push(...structuredClone(carried));
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension checkpoint carry failed',
        );
        throw error;
      }
    }

    return parts;
  }

  async runCheckpointApplyingHooks(
    event: CheckpointApplyingEvent,
  ): Promise<{ defer: boolean }> {
    let defer = false;

    for (const ext of this.extensions) {
      if (!ext.onCheckpointApplying) continue;
      const extensionIdentifier = this.identifiersByExtension.get(ext);
      try {
        const result = await ext.onCheckpointApplying(structuredClone(event));
        if (result?.defer === true) {
          defer = true;
          this.extensionDeps.logger.info(
            { extensionIdentifier },
            'Extension deferred checkpoint apply',
          );
        }
      } catch (error) {
        defer = true;
        this.extensionDeps.logger.error(
          { error, extensionIdentifier },
          'Extension onCheckpointApplying hook failed — deferring checkpoint',
        );
      }
    }

    return { defer };
  }

  async runCheckpointAppliedHooks(
    event: CheckpointAppliedEvent,
  ): Promise<void> {
    for (const ext of this.extensions) {
      if (!ext.onCheckpointApplied) continue;
      try {
        await ext.onCheckpointApplied(structuredClone(event));
      } catch (error) {
        this.extensionDeps.logger.error(
          { error, extensionIdentifier: this.identifiersByExtension.get(ext) },
          'Extension onCheckpointApplied hook failed',
        );
      }
    }
  }
}

export function createExtensionHandler(
  deps: ExtensionHandlerDependencies,
): ExtensionHandler {
  return new ExtensionHandlerModule({
    factories: deps.factories,
    extensionDeps: deps.extensionDeps,
    dataDirectory: deps.dataDirectory,
    skillRegistry: deps.skillRegistry,
    sessionId: deps.sessionId,
    introspectionScope: deps.introspectionScope,
    onExtensionUsage: deps.onExtensionUsage,
  });
}
