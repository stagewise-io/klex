import type { Translations } from './messages.ts';

/**
 * TODO(KLEX-116): UNTRANSLATED. Landing page copy that is still waiting for
 * approval. Every locale shows the English source until the copy is final. Then
 * move each row into a catalog with all eleven real translations and delete it
 * here; delete this file once it is empty.
 */
const untranslated = [
  'What customers say about their Klex Bots',
  'Our bots handle the busywork behind our sock shop: sales numbers, product listings, what competitors are up to. We just set the direction.',
  'Our bots work our Shopify store with us: analytics, product data, competitor moves. We brief them in Teams, they get it done.',
  'I drop a name into Attio, our bot does the research. When an idea hits, I just call it and talk it through.',
  'Our bot runs our coding agents on cloud machines. It picks up our T3 threads and keeps every one up to date and working.',
  'We build Klex Bots with Klex Bots. They run our go-to-market, support, marketing and code, so every feature works for us first.',
  'Co-founder & CTO, building Klex',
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
