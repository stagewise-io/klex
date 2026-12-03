/**
 * Key under which repeated recall questions are counted. Merges copies that
 * differ only in Unicode form, case, whitespace or trailing punctuation, and
 * never merges questions whose wording differs.
 */
export function normalizeRecallQuestion(question: string): string {
  return question
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/\s+/gu, ' ')
    .replace(/[\s?.!,]+$/u, '')
    .trim();
}
