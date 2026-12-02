import type { LanguageModelV4 } from '@ai-sdk/provider';
import { wrapLanguageModel } from 'ai';

/**
 * Sends `strict: false` on function tools unless a tool opts in.
 *
 * The Responses protocol treats an omitted `strict` as "strict when the schema
 * can be normalized", which turns every optional parameter into a required
 * one. Models then invent values such as `"/"` for arguments they meant to
 * omit. `@ai-sdk/openai` sends `strict: false` for the same reason;
 * `@ai-sdk/open-responses` omits the field.
 */
export function withNonStrictFunctionTools(
  model: LanguageModelV4,
): LanguageModelV4 {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) =>
        params.tools?.some(
          (tool) => tool.type === 'function' && tool.strict === undefined,
        )
          ? {
              ...params,
              tools: params.tools.map((tool) =>
                tool.type === 'function' && tool.strict === undefined
                  ? { ...tool, strict: false }
                  : tool,
              ),
            }
          : params,
    },
  });
}
