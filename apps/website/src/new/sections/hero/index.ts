import './hero.css';

import { buttonVariants } from '@stagewise/ui';

import { html } from '@/i18n';

import { playHeroIntro } from './intro';

export const heroMarkup = `
      <section class="new-hero" aria-labelledby="new-hero-title">
        <p class="new-eyebrow"><span class="new-eyebrow-word">${html('Meet')}</span> <span class="new-eyebrow-word">Klex Bots</span></p>
        <h1 id="new-hero-title">${html('AI teammates for your business.')}</h1>
        <p class="new-description">${html('ChatGPT and Claude make you faster. Klex Bots take whole jobs off your team’s plate, with their own accounts, on their own schedule.')}</p>
        <a class="new-hero-cta ${buttonVariants({ size: 'lg' })}" data-slot="button" href="https://cloud.klex.bot">${html('Create a Klex Bot')}</a>
      </section>
`;

export function mountHero() {
  const hero = document.querySelector<HTMLElement>('.new-hero');
  if (!hero) throw new Error('The hero container is missing.');
  return playHeroIntro(hero, () => hero.classList.add('has-walk'));
}
