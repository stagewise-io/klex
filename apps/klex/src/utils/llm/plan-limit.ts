import { APICallError } from 'ai';

/**
 * Refusals by the Klex Cloud gateway when an org's plan does not cover a
 * request. `model_not_in_plan` and `allowance_exhausted` (403) refuse one
 * model class; `usage_limit_reached` (402) means no Klex Cloud model is left.
 */
export const PLAN_LIMIT_CODES = [
  'model_not_in_plan',
  'allowance_exhausted',
  'usage_limit_reached',
] as const;
export type PlanLimitCode = (typeof PLAN_LIMIT_CODES)[number];

/** When the exhausted allowance resets: an ISO timestamp or Unix seconds. */
export const ALLOWANCE_RESET_HEADER = 'x-klex-allowance-reset-at';

export interface PlanLimit {
  code: PlanLimitCode;
  /** Epoch milliseconds, or null when the gateway sent no usable reset time. */
  resetAt: number | null;
}

const CODE_STATUS: Record<PlanLimitCode, number> = {
  model_not_in_plan: 403,
  allowance_exhausted: 403,
  usage_limit_reached: 402,
};

const CODE_PATTERN = new RegExp(`\\b(${PLAN_LIMIT_CODES.join('|')})\\b`);
const MAX_CAUSE_DEPTH = 5;

function isPlanLimitCode(value: unknown): value is PlanLimitCode {
  return (
    typeof value === 'string' &&
    (PLAN_LIMIT_CODES as readonly string[]).includes(value)
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

/** Reads `error.code`, `error.type` or `code` from a parsed error envelope. */
function codeFromEnvelope(value: unknown): PlanLimitCode | null {
  const body = record(value);
  if (!body) return null;
  const inner = record(body.error);
  for (const candidate of [inner?.code, inner?.type, body.code]) {
    if (isPlanLimitCode(candidate)) return candidate;
  }
  return null;
}

function codeFromApiError(error: APICallError): PlanLimitCode | null {
  const fromData = codeFromEnvelope(error.data);
  if (fromData) return fromData;
  const body = error.responseBody;
  if (typeof body !== 'string' || body.length === 0) return null;
  try {
    const fromBody = codeFromEnvelope(JSON.parse(body));
    if (fromBody) return fromBody;
  } catch {
    // Not JSON; the envelopes that drop the code still name it in text.
  }
  const match = CODE_PATTERN.exec(body);
  return match ? (match[1] as PlanLimitCode) : null;
}

export function parseAllowanceResetAt(
  value: string | undefined,
): number | null {
  const raw = value?.trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const numeric = Number(raw);
    // Seconds unless the value is clearly already milliseconds.
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

function header(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (headers[name] !== undefined) return headers[name];
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** Errors whose original cause sits on `cause` or, for retries, `lastError`. */
function innerError(error: unknown): unknown {
  const value = record(error);
  if (!value) return undefined;
  return value.lastError ?? value.cause;
}

/**
 * Finds a plan refusal from the Klex Cloud gateway in a generation error,
 * following wrapped causes. Returns null for every other error, including
 * the same status codes without one of the plan codes.
 */
export function extractPlanLimit(error: unknown): PlanLimit | null {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (APICallError.isInstance(current)) {
      const code = codeFromApiError(current);
      if (code === null || current.statusCode !== CODE_STATUS[code])
        return null;
      return {
        code,
        resetAt: parseAllowanceResetAt(
          header(current.responseHeaders, ALLOWANCE_RESET_HEADER),
        ),
      };
    }
    current = innerError(current);
  }
  return null;
}
