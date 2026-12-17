/**
 * `gemini-3.1-flash-live-preview` sometimes puts its reasoning into the output
 * transcription as one unspoken chunk headed `internal thinking` or
 * `Internal thought:`. The first words it actually speaks follow in the same
 * chunk, after a line break or glued to the last sentence without a space.
 */
const LEAKED_THINKING = /^\s*internal (?:thinking|thoughts?)\b/i;
const SPEECH_BOUNDARY = /\n\s*|[.!?…]["'”’)\]]*(?=\p{L})/gu;
/**
 * Speech chunks are a few words long, so a longer tail after the last
 * boundary is still reasoning.
 */
const MAX_SPEECH_HEAD_CHARACTERS = 40;
const ENDS_WITH_PUNCTUATION = /[.!?…,;:]["'”’)\]]*$/u;
const STARTS_WITH_WORD = /^["'“‘(¿¡]?\p{L}/u;

/**
 * Removes a leaked reasoning passage from an output transcription chunk and
 * keeps the speech after it. A chunk with no recognizable speech is dropped
 * whole: losing its first spoken words is better than saving the reasoning.
 */
export function stripLeakedThinking(chunk: string): string {
  const header = LEAKED_THINKING.exec(chunk);
  // Spoken words arrive a few at a time, even when the model says "internal
  // thinking" aloud; the caller heard those, so they stay.
  if (!header || chunk.length - header[0].length <= MAX_SPEECH_HEAD_CHARACTERS)
    return chunk;
  let speechStart = -1;
  for (const match of chunk.matchAll(SPEECH_BOUNDARY))
    if (match.index > header[0].length)
      speechStart = match.index + match[0].length;
  const speech = speechStart < 0 ? '' : chunk.slice(speechStart);
  return speech.length <= MAX_SPEECH_HEAD_CHARACTERS ? speech : '';
}

/**
 * Appends an output transcription chunk to the turn so far. Chunks carry
 * their own spacing, except the first one after a pause such as a tool call,
 * which would otherwise run into the previous sentence.
 */
export function appendOutputTranscript(
  text: string | undefined,
  chunk: string,
): string | undefined {
  if (!chunk) return text;
  if (!text) return chunk;
  return ENDS_WITH_PUNCTUATION.test(text) && STARTS_WITH_WORD.test(chunk)
    ? `${text} ${chunk}`
    : text + chunk;
}
