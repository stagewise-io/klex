import { expect, test } from 'vitest';

import { showDeferredSections } from './deferred-sections';
import { prerenderLandingPage } from './prerender';

test('renders the landing copy and content islands without browser globals', () => {
  const html = prerenderLandingPage();
  expect(html).toContain('AI teammates for your business.');
  expect(html).toContain('What can Klex Bots do?');
  expect(html).toContain(
    'Your organization has untapped automation potential.',
  );
  expect(html.includes('bento-cell')).toBe(showDeferredSections);
  for (const section of ['coworkers', 'guides-faq', 'features']) {
    expect(html).not.toContain(`<div class="new-${section}-mount"></div>`);
  }
});
