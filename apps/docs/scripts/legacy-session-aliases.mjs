import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// A static meta-refresh drops URL fragments. Serve current sessions and
// quickstart and soul pages at pre-tab paths to preserve deep links without JavaScript.
const locales = [
  '',
  'ar',
  'de',
  'es',
  'fr',
  'hi',
  'ja',
  'ko',
  'pt',
  'ru',
  'uk',
  'zh',
];
for (const locale of locales) {
  const base = join('dist', locale);
  const sessionsRoute = locale
    ? 'bot/concepts/cognitive-architecture'
    : 'technical/concepts/cognitive-architecture';
  const source = join(base, sessionsRoute, 'index.html');
  const destination = join(base, 'concepts/cognitive-architecture');
  await mkdir(destination, { recursive: true });
  await copyFile(source, join(destination, 'index.html'));
  if (!locale) {
    const previous = join(base, 'bot/concepts/cognitive-architecture');
    await mkdir(previous, { recursive: true });
    await copyFile(source, join(previous, 'index.html'));
  }
  const soul = join(base, 'concepts/soul');
  await mkdir(soul, { recursive: true });
  await copyFile(
    join(
      base,
      locale
        ? 'bot/concepts/soul/index.html'
        : 'guides/understanding-klex/organization-and-administration/soul/index.html',
    ),
    join(soul, 'index.html'),
  );
  if (!locale) {
    const previous = join(base, 'bot/concepts/soul');
    await mkdir(previous, { recursive: true });
    await copyFile(
      join(
        base,
        'guides/understanding-klex/organization-and-administration/soul/index.html',
      ),
      join(previous, 'index.html'),
    );
  }
  const quickstart = join(base, 'quickstart');
  await mkdir(quickstart, { recursive: true });
  await copyFile(
    join(
      base,
      locale
        ? 'bot/quickstart/index.html'
        : 'guides/getting-started/quickstart/index.html',
    ),
    join(quickstart, 'index.html'),
  );
  if (!locale) {
    const previous = join(base, 'bot/quickstart');
    await mkdir(previous, { recursive: true });
    await copyFile(
      join(base, 'guides/getting-started/quickstart/index.html'),
      join(previous, 'index.html'),
    );
  }
}
