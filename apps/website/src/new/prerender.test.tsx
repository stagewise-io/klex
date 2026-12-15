import { readFile } from 'node:fs/promises';

import { expect, test } from 'vitest';

import { prerenderLandingPage } from './prerender';
import { officeMarkup } from './sections/trust/office';

test('renders the landing copy and content islands without browser globals', () => {
  const html = prerenderLandingPage();
  expect(html).toContain('AI teammates for your business.');
  expect(html).toContain('What can Klex Bots do?');
  expect(html).toContain('bento-cell');
  expect(html).toContain('Miss Mineva’s');
  expect(html).toContain('Minever Zevker');
  expect(html).toContain('Our bots work our Shopify store with us:');
  expect(html).toContain('class="new-hero-actions"');
  expect(html).toContain('class="new-hero-producthunt"');
  expect(html).toContain(
    'https://www.producthunt.com/products/klex-bots/reviews/new?',
  );
  expect(html).toContain('product_id=1412794');
  expect(html).toContain('utm_campaign=badge-product_review');
  expect(html).not.toContain('utm_source=badge-product_review');
  expect(html).toContain('rel="noopener noreferrer"');
  for (const section of ['coworkers', 'guides-faq', 'features']) {
    expect(html).not.toContain(`<div class="new-${section}-mount"></div>`);
  }
});

test('leaves office bot shadows to the rendered mascot images', () => {
  expect(officeMarkup).toContain('data-office-bot=');
  expect(officeMarkup).not.toContain('office-bot-shadow');
});

test('keeps the entire hero action group visible without JavaScript', async () => {
  const template = await readFile(
    new URL('../../index.html', import.meta.url),
    'utf8',
  );
  const noscript = template.match(/<noscript>([\s\S]*?)<\/noscript>/)?.[1];
  expect(noscript).toContain('.new-hero .new-hero-actions');
});
