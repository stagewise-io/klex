import { APICallError, NoOutputGeneratedError } from 'ai';
import { describe, expect, it } from 'vitest';

import { classifyGenerationError } from './classify-generation-error';
import { extractPlanLimit, parseAllowanceResetAt } from './plan-limit';

function gatewayError(
  statusCode: number,
  responseBody: string,
  responseHeaders?: Record<string, string>,
): APICallError {
  return new APICallError({
    url: 'https://gateway.test/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody,
    ...(responseHeaders !== undefined && { responseHeaders }),
    isRetryable: false,
    message: 'refused',
  });
}

function openAiBody(code: string): string {
  return JSON.stringify({ error: { message: 'refused', type: code, code } });
}

describe('extractPlanLimit', () => {
  it('reads the code and reset time from a gateway refusal', () => {
    expect(
      extractPlanLimit(
        gatewayError(403, openAiBody('allowance_exhausted'), {
          'x-klex-allowance-reset-at': '2027-01-01T00:00:00Z',
        }),
      ),
    ).toEqual({
      code: 'allowance_exhausted',
      resetAt: Date.parse('2027-01-01T00:00:00Z'),
    });
    expect(
      extractPlanLimit(gatewayError(402, openAiBody('usage_limit_reached'))),
    ).toEqual({ code: 'usage_limit_reached', resetAt: null });
  });

  it('finds the code in envelopes that do not carry it as a field', () => {
    const anthropic = JSON.stringify({
      type: 'error',
      error: { type: 'permission_error', message: 'model_not_in_plan' },
    });
    expect(extractPlanLimit(gatewayError(403, anthropic))?.code).toBe(
      'model_not_in_plan',
    );
  });

  it('trusts a structured code over a plan code named in the text', () => {
    const body = JSON.stringify({
      error: {
        code: 'insufficient_credits',
        message: 'not usage_limit_reached',
      },
    });
    expect(extractPlanLimit(gatewayError(402, body))).toBeNull();
  });

  it('follows wrapped causes', () => {
    const wrapped = new NoOutputGeneratedError({
      cause: gatewayError(403, openAiBody('model_not_in_plan')),
    });
    expect(extractPlanLimit(wrapped)?.code).toBe('model_not_in_plan');
  });

  it('ignores other errors and mismatched status codes', () => {
    expect(
      extractPlanLimit(gatewayError(402, openAiBody('insufficient_credits'))),
    ).toBeNull();
    expect(
      extractPlanLimit(gatewayError(403, openAiBody('usage_limit_reached'))),
    ).toBeNull();
    expect(
      extractPlanLimit(gatewayError(402, openAiBody('allowance_exhausted'))),
    ).toBeNull();
    expect(extractPlanLimit(new Error('allowance_exhausted'))).toBeNull();
  });
});

describe('parseAllowanceResetAt', () => {
  it('accepts ISO timestamps, Unix seconds and milliseconds', () => {
    const at = Date.parse('2027-01-01T00:00:00Z');
    expect(parseAllowanceResetAt('2027-01-01T00:00:00Z')).toBe(at);
    expect(parseAllowanceResetAt(String(at / 1000))).toBe(at);
    expect(parseAllowanceResetAt(String(at))).toBe(at);
    expect(parseAllowanceResetAt('soon')).toBeNull();
    expect(parseAllowanceResetAt('9'.repeat(30))).toBeNull();
    expect(parseAllowanceResetAt(undefined)).toBeNull();
  });
});

describe('classifyGenerationError with plan limits', () => {
  it('treats every plan refusal as a model error, including 402', () => {
    for (const [status, code] of [
      [403, 'model_not_in_plan'],
      [403, 'allowance_exhausted'],
      [402, 'usage_limit_reached'],
    ] as const) {
      const result = classifyGenerationError(
        gatewayError(status, openAiBody(code)),
      );
      expect(result).toMatchObject({
        isModelError: true,
        isRequestRejected: false,
        planLimit: { code },
      });
    }
  });

  it('keeps an unrelated 402 a request rejection', () => {
    const result = classifyGenerationError(
      gatewayError(402, openAiBody('insufficient_credits')),
    );
    expect(result.isRequestRejected).toBe(true);
    expect(result.planLimit).toBeUndefined();
  });
});
