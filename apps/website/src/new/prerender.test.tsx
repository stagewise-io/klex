import { readFile } from 'node:fs/promises';

import { expect, test } from 'vitest';

import { prerenderLandingPage } from './prerender';
import { officeMarkup } from './sections/trust/office';
import { officeMembers } from './sections/trust/office-members';

test('renders the landing copy and content islands without browser globals', () => {
  const html = prerenderLandingPage();
  expect(html).toContain('AI teammates for your business.');
  expect(html).toContain('What can Klex Bots do?');
  expect(html).toContain('bento-cell');
  expect(html).toContain('class="new-hero-actions"');
  expect(html).not.toContain('producthunt');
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

test('provides office Bot descriptions without JavaScript', () => {
  const page = prerenderLandingPage();
  const fallback = page
    .match(/<noscript>[\s\S]*?<\/noscript>/g)
    ?.find((block) => block.includes('trust-bot-fallback'));
  expect(fallback).toBeDefined();
  const bots = officeMembers.filter((member) => member.kind === 'bot');
  expect(bots.map((bot) => bot.name)).toEqual([
    'Kristine',
    'Jonathan',
    'Harry',
  ]);
  for (const bot of bots) {
    expect(fallback).toContain(bot.name);
    expect(fallback).toContain(bot.role);
    expect(fallback).toContain(bot.work);
  }
  expect(fallback).toContain('.trust-interaction-hint { display: none; }');
  expect(officeMarkup).not.toContain('Hover over a bot to see what they do.');
});
