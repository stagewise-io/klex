import { readFile } from 'node:fs/promises';

import artwork from 'virtual:klex-static-mascots';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { harryLook, heroLooks, staticMascotLooks } from '../bot-looks';
import { slackMessageMarkup } from '../slack-message';
import { ProgressiveMascot } from './progressive-mascot';
import { StaticIcon } from './static-icon';
import { StaticMascot } from './static-mascot';

it('prerenders animated mascots as cached image placeholders without animation SVG', () => {
  const html = renderToStaticMarkup(
    <ProgressiveMascot snapshot="brand" size={54} width={254} layout="track" />,
  );
  expect(html).toContain('data-mascot-fallback');
  expect(html).toContain('mascot-static-');
  expect(html).toContain('width:254px');
  expect(html).not.toContain('<svg');
  expect(html).toContain('top:0');
});

it('renders hashed assets identically for server and client without inline geometry', () => {
  const html = renderToStaticMarkup(<StaticMascot name="monica" size={64} />);
  expect(html).toContain('/mascot-static/mascot-static-');
  expect(html).not.toContain('<svg');
  expect(html).toContain('width="64"');
  expect(artwork.monica.src).toMatch(/\.png$/);
  expect(html).not.toContain('translateY');
  expect(
    new Set(Object.values(artwork).map((asset) => asset.src)).size,
  ).toBeGreaterThan(2);
});

it('preserves the external SVG fragment used by every connector icon', async () => {
  for (const name of ['slack', 'discord', 'github'] as const) {
    const source = await readFile(
      new URL(`../../../public${artwork[name].src}`, import.meta.url),
      'utf8',
    );
    expect(source).toContain('<g id="artwork">');
    expect(renderToStaticMarkup(<StaticIcon name={name} />)).toContain(
      `${artwork[name].src}#artwork`,
    );
  }
});

it('keeps each character material consistent between scenes and static aliases', () => {
  expect(heroLooks.jonathan.material).toBe('teddy');
  expect(heroLooks.jonathan.color).toBe('#d6b28c');
  expect(heroLooks.kristine.material).toBe('long-pile');
  expect(heroLooks.kristine.color).toBe('#f5bfd3');
  expect(heroLooks.monica.material).toBe('sackcloth');
  expect(heroLooks.monica.color).toBe('#c8e7a7');
  expect(heroLooks.jeff.material).toBe('waffle');
  expect(harryLook.material).toBe('velour');
  expect(harryLook.color).toBe('#a5caff');
  expect(harryLook.shape.id).toBe('box');
  expect(harryLook.shape.edgeProfile).toBe('pillow');
  expect(staticMascotLooks.harry).toBe(harryLook);
  for (const [name, look] of Object.entries(heroLooks)) {
    expect(staticMascotLooks[`slack-${name}`]).toBe(look);
    expect(artwork[`slack-${name}`].src).toBe(artwork[name].src);
    const html = slackMessageMarkup({
      name,
      bot: name as 'monica',
      time: '9:00',
      body: 'Hello',
    });
    expect(html).toContain(artwork[name].src);
    expect(html).not.toContain('<svg');
  }
});
