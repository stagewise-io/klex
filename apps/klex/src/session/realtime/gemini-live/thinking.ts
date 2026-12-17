import type { GeminiLiveThinkingLevel } from '@/config';

/**
 * Thinking settings for one Gemini Live session, from the selected model and
 * the configured `providerOptions.google.live.thinkingLevel`.
 *
 * Live models disagree on `thinkingLevel`: `gemini-3.8-live-extended-thinking`
 * rejects a setup without one and does not accept `MINIMAL`,
 * `gemini-live-duplex-1` defaults to `medium` and does not accept `minimal`,
 * `gemini-3.8-live`
 * and the 2.5 native-audio models reject it, and `gemini-live-1`,
 * `gemini-4-live` and `gemini-3.1-flash-live-preview` accept it optionally.
 * See https://ai.google.dev/gemini-api/docs/live-api/thinking.
 */
export interface GeminiLiveThinking {
  /** Wire value for `generationConfig.thinkingConfig.thinkingLevel`. */
  readonly thinkingLevel?: Uppercase<GeminiLiveThinkingLevel>;
  /**
   * Background reasoning only accepts `NON_BLOCKING` function declarations,
   * and `turnComplete` then ends an utterance rather than the interaction.
   */
  readonly backgroundReasoning: boolean;
  /** Why a configured level was not sent as configured. */
  readonly adjustment?: string;
}

interface ThinkingPolicy {
  readonly pattern: RegExp;
  /** Levels the model accepts; empty when it rejects `thinkingLevel`. */
  readonly levels: readonly GeminiLiveThinkingLevel[];
  /** Level sent when none is configured; omitted when the model has a default. */
  readonly required?: GeminiLiveThinkingLevel;
  readonly asyncReasoning: boolean;
}

const ALL_LEVELS = ['minimal', 'low', 'medium', 'high'] as const;

const POLICIES: readonly ThinkingPolicy[] = [
  {
    pattern: /^gemini-3\.8-live-extended-thinking(?:-|$)/,
    levels: ['low', 'medium', 'high'],
    // The lowest accepted level keeps voice replies fastest.
    required: 'low',
    asyncReasoning: true,
  },
  {
    pattern: /^gemini-live-duplex-1(?:-|$)/,
    levels: ['low', 'medium', 'high'],
    // Google's default, sent so the session reports the level it runs with.
    required: 'medium',
    asyncReasoning: true,
  },
  {
    pattern: /^(?:gemini-live-1|gemini-4-live)(?:-(?:preview|\d).*)?$/,
    levels: ALL_LEVELS,
    asyncReasoning: true,
  },
  {
    pattern: /^gemini-3\.1-flash-live(?:-|$)/,
    levels: ALL_LEVELS,
    asyncReasoning: false,
  },
  {
    pattern:
      /^gemini-(?:3\.8-live|4-live-translate|3\.5-live-translate)(?:-|$)/,
    levels: [],
    asyncReasoning: false,
  },
  { pattern: /native-audio/, levels: [], asyncReasoning: false },
];

export function geminiLiveThinking(
  modelId: string,
  configured: GeminiLiveThinkingLevel | undefined,
): GeminiLiveThinking {
  const normalized = modelId.replace(/^(?:models|google)\//i, '');
  const policy = POLICIES.find(({ pattern }) => pattern.test(normalized));
  // Unknown models get a level only when the operator configured one.
  if (!policy)
    return configured === undefined
      ? { backgroundReasoning: false }
      : {
          thinkingLevel: wire(configured),
          backgroundReasoning: false,
        };
  if (policy.levels.length === 0)
    return {
      backgroundReasoning: false,
      ...(configured !== undefined && {
        adjustment: `${normalized} does not accept thinkingLevel; omitting the configured '${configured}'`,
      }),
    };
  let level = configured ?? policy.required;
  let adjustment: string | undefined;
  if (level !== undefined && !policy.levels.includes(level)) {
    const fallback = policy.required;
    adjustment = `${normalized} does not accept thinkingLevel '${level}'; ${fallback === undefined ? 'omitting it' : `using '${fallback}'`}`;
    level = fallback;
  }
  return {
    ...(level !== undefined && { thinkingLevel: wire(level) }),
    backgroundReasoning:
      policy.asyncReasoning && level !== undefined && level !== 'minimal',
    ...(adjustment !== undefined && { adjustment }),
  };
}

function wire(
  level: GeminiLiveThinkingLevel,
): Uppercase<GeminiLiveThinkingLevel> {
  return level.toUpperCase() as Uppercase<GeminiLiveThinkingLevel>;
}
