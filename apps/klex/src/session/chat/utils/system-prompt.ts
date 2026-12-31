import { LINES_FORMAT_PROMPT } from './history-view/blocks';

/** Assembles the base prompt and extension contributions. */
export function assembleInferenceInstructions(
  baseInstructions: string,
  parts: readonly string[] = [],
): string {
  return [
    baseInstructions,
    ...(baseInstructions.includes(LINES_FORMAT_PROMPT)
      ? []
      : [LINES_FORMAT_PROMPT]),
    ...parts,
  ]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n\n');
}
