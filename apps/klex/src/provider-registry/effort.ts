import type { JSONObject, LanguageModelV4CallOptions } from '@ai-sdk/provider';

export type EffortTier = 'low' | 'medium' | 'high' | 'exceptional';
export type EffortIntent = EffortTier | 'off' | 'provider-default';
export type NativeEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';
export interface EffortEvidence {
  readonly source: 'reviewed' | 'discovered' | 'operator' | 'tentative';
  readonly reference: string;
  readonly reviewedAt?: string;
}
export type EffortControl =
  | {
      readonly kind: 'levels';
      readonly values: readonly NativeEffort[];
      readonly default?: NativeEffort;
    }
  | {
      readonly kind: 'budget';
      readonly minimum: number;
      readonly maximum: number;
      readonly outputHeadroom: number;
      readonly defaultMaxOutputTokens?: number;
      readonly budgets: Readonly<Partial<Record<EffortTier, number>>>;
    }
  | { readonly kind: 'switch'; readonly canDisable: boolean };
export type EffortEncoding =
  | 'portable'
  | 'compatible'
  | 'openrouter'
  | 'anthropic-budget'
  | 'google-budget'
  | 'google-level'
  | 'anthropic-adaptive';
export type EffortCapability =
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | {
      readonly kind: 'fixed';
      readonly enabled: boolean;
      readonly evidence: EffortEvidence;
    }
  | {
      readonly kind: 'controlled';
      readonly controls: readonly EffortControl[];
      readonly encoding: EffortEncoding;
      readonly namespace: string;
      readonly mandatory: boolean;
      readonly defaultEnabled?: boolean;
      readonly defaultLevel?: NativeEffort;
      readonly evidence: EffortEvidence;
    };
export interface EffortIdentity {
  readonly providerId: string;
  readonly providerType: string;
  readonly modelId: string;
}
export interface EffortResolution {
  readonly identity: EffortIdentity;
  readonly requested: EffortIntent;
  readonly status:
    | 'exact'
    | 'approximate'
    | 'fixed'
    | 'unknown'
    | 'unsupported'
    | 'tentative'
    | 'provider-default';
  readonly effective?: NativeEffort | number | boolean;
  readonly reasoning?: LanguageModelV4CallOptions['reasoning'];
  readonly providerOptions?: Record<string, JSONObject>;
  readonly reason: string;
  readonly evidence?: EffortEvidence;
}

const levels: readonly NativeEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
const target: Record<EffortTier, NativeEffort> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  exceptional: 'max',
};
const reasoningKeys = new Set([
  'reasoningEffort',
  'reasoning_effort',
  'reasoning',
  'thinking',
  'thinkingConfig',
  'reasoningConfig',
  'enable_thinking',
  'thinking_budget',
  'output_config',
  'effort',
]);

/** Preserve every explicit reasoning control, including controls in foreign namespaces. */
export function hasFixedEffort(
  options: Record<string, JSONObject> | undefined,
): boolean {
  return Object.values(options ?? {}).some((value) =>
    Object.entries(value).some(([key, option]) =>
      isReasoningOption(key, option),
    ),
  );
}

/** Anthropic output_config also carries non-reasoning settings such as format. */
function isReasoningOption(key: string, option: unknown): boolean {
  if (!reasoningKeys.has(key)) return false;
  if (key !== 'output_config' || !isPlainObject(option)) return true;
  return Object.hasOwn(option, 'effort');
}

function isPlainObject(value: unknown): value is JSONObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Removes every explicit reasoning control so effort can be re-resolved. */
export function withoutReasoningOptions(
  options: Record<string, JSONObject> | undefined,
): Record<string, JSONObject> | undefined {
  if (!options) return undefined;
  return Object.fromEntries(
    Object.entries(options).map(([namespace, value]) => [
      namespace,
      Object.fromEntries(
        Object.entries(value).flatMap(([key, option]) => {
          if (!isReasoningOption(key, option)) return [[key, option]];
          if (key !== 'output_config' || !isPlainObject(option)) return [];
          const { effort: _effort, ...rest } = option;
          return Object.keys(rest).length > 0 ? [[key, rest]] : [];
        }),
      ) as JSONObject,
    ]),
  );
}

/** Only exact reviewed generations; opaque deployments and new aliases stay unknown. */
export function reviewedEffortCapability(
  identity: EffortIdentity,
): EffortCapability {
  if (identity.providerType === 'typesafe-ai')
    return { kind: 'unsupported', reason: 'evaluation-only' };
  if (
    identity.providerType === 'google-gemini' ||
    identity.providerType === 'google-vertex'
  ) {
    const modelId = identity.modelId.replace(/^models\//, '');
    const namespace =
      identity.providerType === 'google-vertex' ? 'vertex' : 'google';
    const evidence: EffortEvidence = {
      source: 'reviewed',
      reference:
        namespace === 'vertex'
          ? 'https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking'
          : 'https://aistudio.google.com/docs/thinking',
      reviewedAt: '2026-12-09',
    };
    const standardLevels = ['low', 'medium', 'high'] as const;
    const minimalLevels = ['minimal', ...standardLevels] as const;
    const modelLevels: Record<string, readonly NativeEffort[]> = {
      'gemini-4-carbon': standardLevels,
      // Gemini 4 Neon/Hydrogen also document xhigh; @ai-sdk/google@4.0.87
      // accepts only minimal|low|medium|high, so exceptional is not enabled.
      'gemini-4-neon': standardLevels,
      'gemini-4-hydrogen': standardLevels,
      'gemini-3.8-flash': minimalLevels,
      'gemini-3.6-flash': minimalLevels,
      'gemini-3.5-flash-lite': minimalLevels,
      'gemini-3.1-flash-lite': minimalLevels,
      'gemini-3.1-pro-preview': standardLevels,
      'gemini-3-flash-preview': minimalLevels,
    };
    const values = Object.hasOwn(modelLevels, modelId)
      ? modelLevels[modelId]
      : undefined;
    if (values) {
      const defaultLevel = [
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
      ].includes(modelId)
        ? 'minimal'
        : 'high';
      return {
        kind: 'controlled',
        controls: [{ kind: 'levels', values, default: defaultLevel }],
        encoding: 'google-level',
        namespace,
        // Minimal reduces thinking but does not guarantee it is disabled.
        mandatory: true,
        defaultEnabled: true,
        defaultLevel,
        evidence,
      };
    }
    if (modelId === 'gemini-2.5-flash-lite')
      return {
        kind: 'controlled',
        controls: [
          {
            kind: 'budget',
            budgets: { low: 1_024, medium: 4_096, high: 16_384 },
            minimum: 512,
            maximum: 24_576,
            outputHeadroom: 4_096,
            defaultMaxOutputTokens: 65_536,
          },
        ],
        encoding: 'google-budget',
        namespace,
        mandatory: false,
        defaultEnabled: false,
        evidence,
      };
  }
  if (
    identity.providerType === 'openai' &&
    ['o3', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(
      identity.modelId,
    )
  ) {
    return {
      kind: 'controlled',
      controls: [{ kind: 'levels', values: ['low', 'medium', 'high'] }],
      encoding: 'portable',
      namespace: 'openai',
      mandatory: true,
      evidence: {
        source: 'reviewed',
        reference: 'https://developers.openai.com/api/docs/guides/reasoning',
      },
    };
  }
  if (
    identity.providerType === 'anthropic' &&
    ['claude-sonnet-4-6', 'claude-opus-4-6'].includes(identity.modelId)
  ) {
    return {
      kind: 'controlled',
      controls: [{ kind: 'levels', values: ['low', 'medium', 'high'] }],
      encoding: 'anthropic-adaptive',
      namespace: 'anthropic',
      mandatory: false,
      evidence: {
        source: 'reviewed',
        reference:
          'https://platform.claude.com/docs/en/build-with-claude/effort',
      },
    };
  }
  return { kind: 'unknown', reason: 'No exact reviewed effort profile' };
}

/** Strict parser for OpenRouter catalog data. A reasoning boolean is insufficient. */
export function ollamaEffortCapability(
  value: unknown,
): EffortCapability | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const data = value as Record<string, unknown>;
  if (
    !Array.isArray(data.values) ||
    data.values.length === 0 ||
    data.values.length > levels.length ||
    !data.values.every(
      (item) =>
        typeof item === 'string' && levels.includes(item as NativeEffort),
    ) ||
    new Set(data.values).size !== data.values.length ||
    !data.values.includes(data.default)
  )
    return undefined;
  return {
    kind: 'controlled',
    controls: [
      {
        kind: 'levels',
        values: [...data.values] as NativeEffort[],
        default: data.default as NativeEffort,
      },
    ],
    encoding: 'compatible',
    namespace: 'ollama',
    mandatory: !data.values.includes('none'),
    evidence: {
      source: 'discovered',
      reference: 'https://docs.ollama.com/capabilities/thinking',
    },
  };
}

export function openRouterEffortCapability(
  value: unknown,
): EffortCapability | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const data = value as Record<string, unknown>;
  if (
    !Array.isArray(data.supported_efforts) ||
    data.supported_efforts.length === 0 ||
    data.supported_efforts.length > levels.length ||
    typeof data.mandatory !== 'boolean'
  )
    return undefined;
  const supported = data.supported_efforts;
  if (
    !supported.every(
      (item): item is NativeEffort =>
        typeof item === 'string' && levels.includes(item as NativeEffort),
    ) ||
    new Set(supported).size !== supported.length ||
    (data.mandatory && supported.includes('none'))
  )
    return undefined;
  if (
    data.default_effort !== undefined &&
    !supported.includes(data.default_effort as NativeEffort)
  )
    return undefined;
  return {
    kind: 'controlled',
    controls: [
      {
        kind: 'levels',
        values: [...supported],
        ...(data.default_effort !== undefined && {
          default: data.default_effort as NativeEffort,
        }),
      },
    ],
    encoding: 'openrouter',
    namespace: 'openrouter',
    mandatory: data.mandatory,
    evidence: {
      source: 'discovered',
      reference: 'https://openrouter.ai/api/v1/models',
    },
  };
}

export function resolveEffort(input: {
  readonly identity: EffortIdentity;
  readonly intent: EffortIntent;
  readonly capability: EffortCapability;
  readonly providerOptions?: Record<string, JSONObject>;
  readonly maxOutputTokens?: number;
}): EffortResolution {
  const providerOptions =
    input.providerOptions && structuredClone(input.providerOptions);
  const base = {
    identity: { ...input.identity },
    requested: input.intent,
    providerOptions,
  };
  if (hasFixedEffort(providerOptions))
    return { ...base, status: 'fixed', reason: 'explicit-reasoning-options' };
  if (input.intent === 'provider-default')
    return {
      ...base,
      status: 'provider-default',
      reason: 'configured-default',
    };
  const capability = input.capability;
  if (capability.kind === 'unknown' || capability.kind === 'unsupported')
    return { ...base, status: capability.kind, reason: capability.reason };
  if (capability.kind === 'fixed')
    return {
      ...base,
      status: 'fixed',
      effective: capability.enabled,
      reason: 'model-fixed',
      evidence: capability.evidence,
    };
  const evidence = capability.evidence;
  if (capability.controls.length !== 1)
    return {
      ...base,
      status: 'unsupported',
      reason: 'combined-controls-require-reviewed-encoder',
      evidence,
    };
  if (input.intent === 'off' && capability.mandatory)
    return {
      ...base,
      status: 'unsupported',
      reason: 'mandatory-thinking',
      evidence,
    };
  if (input.intent === 'off' && capability.encoding === 'anthropic-adaptive')
    return {
      ...base,
      status: evidence.source === 'tentative' ? 'tentative' : 'exact',
      effective: false,
      reason: 'native-disable',
      evidence,
      providerOptions: {
        ...providerOptions,
        [capability.namespace]: {
          ...providerOptions?.[capability.namespace],
          thinking: { type: 'disabled' },
        },
      },
    };
  if (
    input.intent === 'off' &&
    capability.encoding === 'google-budget' &&
    !capability.mandatory
  )
    return {
      ...base,
      status: evidence.source === 'tentative' ? 'tentative' : 'exact',
      effective: 0,
      reason: 'native-disable',
      evidence,
      providerOptions: {
        ...providerOptions,
        [capability.namespace]: {
          ...providerOptions?.[capability.namespace],
          thinkingConfig: { thinkingBudget: 0 },
        },
      },
    };
  const discrete = capability.controls.find(
    (control) => control.kind === 'levels',
  );
  const budget = capability.controls.find(
    (control) => control.kind === 'budget',
  );
  const toggle = capability.controls.find(
    (control) => control.kind === 'switch',
  );
  let effective: NativeEffort | number | boolean;
  let exact = true;
  if (discrete) {
    const desired = input.intent === 'off' ? 'none' : target[input.intent];
    const available = levels.filter(
      (level) =>
        discrete.values.includes(level) &&
        (!capability.mandatory || level !== 'none'),
    );
    const selected =
      desired === 'none'
        ? available.find((level) => level === 'none')
        : available.find(
            (level) => levels.indexOf(level) >= levels.indexOf(desired),
          );
    // Never silently choose a lower-than-requested level.
    if (!selected)
      return {
        ...base,
        status: 'unsupported',
        reason: 'requested-level-unavailable',
        evidence,
      };
    effective = selected;
    exact = selected === desired;
  } else if (budget) {
    if (input.intent === 'off')
      return {
        ...base,
        status: 'unsupported',
        reason: 'budget-off-not-declared',
        evidence,
      };
    const selected = budget.budgets[input.intent];
    if (selected === undefined)
      return {
        ...base,
        status: 'unsupported',
        reason: 'requested-level-unavailable',
        evidence,
      };
    const maxOutputTokens =
      input.maxOutputTokens ?? budget.defaultMaxOutputTokens;
    if (
      !Number.isSafeInteger(selected) ||
      !Number.isSafeInteger(budget.minimum) ||
      budget.minimum < 0 ||
      !Number.isSafeInteger(budget.maximum) ||
      budget.maximum < budget.minimum ||
      !Number.isSafeInteger(budget.outputHeadroom) ||
      budget.outputHeadroom < 1 ||
      selected < budget.minimum ||
      selected > budget.maximum ||
      !Number.isSafeInteger(maxOutputTokens) ||
      selected + budget.outputHeadroom > (maxOutputTokens ?? 0)
    )
      return {
        ...base,
        status: 'unsupported',
        reason: 'invalid-budget-or-output-headroom',
        evidence,
      };
    effective = selected;
  } else if (toggle) {
    if (input.intent === 'off' && !toggle.canDisable)
      return {
        ...base,
        status: 'unsupported',
        reason: 'cannot-disable',
        evidence,
      };
    effective = input.intent !== 'off';
    exact = false;
  } else
    return {
      ...base,
      status: 'unknown',
      reason: 'empty-control-profile',
      evidence,
    };
  const status =
    evidence.source === 'tentative'
      ? 'tentative'
      : exact
        ? 'exact'
        : 'approximate';
  if (capability.encoding === 'portable') {
    if (typeof effective !== 'string' || effective === 'max')
      return {
        ...base,
        status: 'unsupported',
        reason: 'portable-encoding-unavailable',
        evidence,
      };
    return {
      ...base,
      status,
      effective,
      reasoning: effective,
      evidence,
      reason: 'portable-level',
    };
  }
  let generated: JSONObject;
  if (capability.encoding === 'compatible' && typeof effective === 'string')
    generated = { reasoningEffort: effective };
  else if (
    capability.encoding === 'anthropic-adaptive' &&
    typeof effective === 'string'
  )
    generated = { thinking: { type: 'adaptive' }, effort: effective };
  else if (
    capability.encoding === 'openrouter' &&
    typeof effective === 'string'
  )
    generated = { reasoning: { effort: effective } };
  else if (
    capability.encoding === 'anthropic-budget' &&
    typeof effective === 'number'
  )
    generated = { thinking: { type: 'enabled', budgetTokens: effective } };
  else if (
    capability.encoding === 'google-level' &&
    typeof effective === 'string' &&
    ['minimal', 'low', 'medium', 'high'].includes(effective)
  )
    generated = { thinkingConfig: { thinkingLevel: effective } };
  else if (
    capability.encoding === 'google-budget' &&
    typeof effective === 'number'
  )
    generated = { thinkingConfig: { thinkingBudget: effective } };
  else
    return {
      ...base,
      status: 'unsupported',
      reason: 'encoder-control-mismatch',
      evidence,
    };
  return {
    ...base,
    status,
    effective,
    evidence,
    reason: 'native-control',
    providerOptions: {
      ...providerOptions,
      [capability.namespace]: {
        ...providerOptions?.[capability.namespace],
        ...generated,
      },
    },
  };
}
