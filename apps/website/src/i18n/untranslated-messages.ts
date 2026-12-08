import type { Translations } from './messages.ts';

/**
 * TODO(KLEX-116): UNTRANSLATED. Landing page copy that is still waiting for
 * approval. Every locale shows the English source until the copy is final. Then
 * move each row into a catalog with all eleven real translations and delete it
 * here; delete this file once it is empty.
 */
const untranslated = [
  'What customers say about their Klex Bots',
  'Our bot keeps an eye on Shopify for us and tells the team in Teams what to reorder before anything sells out.',
  'We build an AI agent for accounting, so of course a bot runs our pipeline too. It books demos while we build.',
  'Every new terminal used to cost us a week of spreadsheet cleanup. Now our bot does it, and our engineers stay on the product.',
] as const;

const english = (source: string): Translations => [
  source,
  source,
  source,
  source,
  source,
  source,
  source,
  source,
  source,
  source,
  source,
];

export const untranslatedMessages = Object.fromEntries(
  untranslated.map((source) => [source, english(source)]),
) as Record<(typeof untranslated)[number], Translations>;
