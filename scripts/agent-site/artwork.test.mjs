import { expect, it } from 'vitest';

import { createStaticArtwork } from './artwork.mjs';

it('extracts plain SVG geometry but leaves hydrated islands untouched', () => {
  const body = `<path d="${'M1 2L3 4 '.repeat(40)}" fill="currentColor"/>`;
  const result = createStaticArtwork().extract(
    `<svg class="klex-mascot">${body}</svg><div class="new-features-mount"><svg>${body}</svg></div><div class="new-use-cases-mount"><ul><li><svg>${body}</svg></li></ul></div>`,
  );
  expect(result.assets).toHaveLength(1);
  expect(result.assets[0].path).toContain('artwork-static-');
  expect(result.html).toContain('<use href="/assets/artwork-static-');
  expect(result.html).toContain(
    `<div class="new-features-mount"><svg>${body}</svg></div>`,
  );
  expect(result.html).toContain(`<li><svg>${body}</svg></li>`);
});

it('leaves small inline icons in place', () => {
  const html = '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6"/></svg>';
  expect(createStaticArtwork().extract(html)).toEqual({ html, assets: [] });
});
