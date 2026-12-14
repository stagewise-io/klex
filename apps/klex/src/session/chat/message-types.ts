import type { UIMessage } from 'ai';

import type { ContextDataUIPart } from '@/session/inbox';
import type { McpInvocation } from '@/tool-provider';

import type { AgentUITools } from './tools';

/** Configured provider and model that generated an assistant message. */
export interface MessageProducer {
  providerId: string;
  modelId: string;
}

/**
 * Extension to the metadata of UI messages for agents
 */
export type UIMessageMetadata = {
  /** Set on assistant messages generated since replay scoping was added. */
  producer?: MessageProducer;
};

/**
 * Custom data part that signals the model should continue its previous
 * generation (e.g. after truncation or a salvaged partial response).
 * The converter turns this into a text part with content "Continue.".
 */
export type ContinueDataUIPart = Record<string, never>;

/**
 * Custom data part that signals the model should review new input that
 * arrived during its previous turn and decide whether to do more.
 * The converter turns this into a text part with a review prompt.
 */
export type CheckDataUIPart = Record<string, never>;

/**
 * Custom data part that re-triggers a turn the runtime cut off as runaway.
 * The converter turns this into a short note asking for a new approach.
 */
export type TurnStoppedDataUIPart = { reason: string };

/**
 * Core custom data part types. Only types that are fundamental to the
 * session itself live here — extension-defined data parts are NOT
 * registered centrally. Extensions define their own part types locally
 * and use the helpers from `extension-api.ts` (`createDataPart`,
 * `isDataPartOf`, `blockPartTransformer`) for type-safe creation,
 * consumption, and transformation.
 */
export type CustomUIDataParts = {
  mcpInvocations: McpInvocation[];
  context: ContextDataUIPart;
  continue: ContinueDataUIPart;
  check: CheckDataUIPart;
  turnStopped: TurnStoppedDataUIPart;
};

export type ExtendedUIMessage = UIMessage<
  UIMessageMetadata,
  CustomUIDataParts,
  AgentUITools
>;
