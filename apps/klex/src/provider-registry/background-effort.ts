import type { JSONObject, LanguageModelV4CallOptions } from '@ai-sdk/provider';

import type { ModelSelectionEntry } from '@/config';

import { type EffortIntent, withoutReasoningOptions } from './effort';
import type { ProviderModelResolver } from './provider-registry';

/** Off applies when a tight output cap cannot fit even a low thinking budget. */
const BACKGROUND_GENERATION_EFFORTS: readonly EffortIntent[] = ['low', 'off'];

export interface BackgroundGenerationOptions {
  providerOptions?: Record<string, JSONObject>;
  reasoning?: LanguageModelV4CallOptions['reasoning'];
}

/**
 * Call options for one-shot, non-streaming background generations that reuse
 * a chat model. Large single requests at the chat's reasoning effort can
 * outlast provider and gateway deadlines, so the selection's own reasoning
 * controls are replaced by low effort, or disabled thinking where low does
 * not fit. Models without a controllable effort keep their configured options.
 */
export function resolveBackgroundGenerationOptions(
  resolver: Pick<ProviderModelResolver, 'resolveEffort'>,
  entry: ModelSelectionEntry,
  configuredOptions: Readonly<Record<string, unknown>> | undefined,
  maxOutputTokens?: number,
): BackgroundGenerationOptions {
  const configured = configuredOptions as
    | Record<string, JSONObject>
    | undefined;
  const reference = {
    ...entry,
    providerOptions: withoutReasoningOptions(configured),
  };
  for (const intent of BACKGROUND_GENERATION_EFFORTS) {
    // Budget profiles must fit thinking plus output headroom in the call's cap.
    const effort = resolver.resolveEffort?.(
      reference,
      intent,
      maxOutputTokens !== undefined ? { maxOutputTokens } : undefined,
    );
    if (
      effort?.status === 'exact' ||
      effort?.status === 'approximate' ||
      effort?.status === 'tentative'
    ) {
      return {
        ...(effort.providerOptions !== undefined && {
          providerOptions: effort.providerOptions,
        }),
        ...(effort.reasoning !== undefined && { reasoning: effort.reasoning }),
      };
    }
  }
  return configured !== undefined ? { providerOptions: configured } : {};
}
