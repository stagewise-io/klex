import './hero.css';

import { flushSync } from 'react-dom';

import { buttonVariants } from '@stagewise/ui';

import { html } from '@/i18n';

import { testimonialsMarkup } from '../testimonials/markup';
import { playHeroIntro } from './intro';
import { mountHeroTeam } from './team';

export const heroMarkup = `
      <section class="new-hero" aria-labelledby="new-hero-title">
        <p class="new-eyebrow"><span class="new-eyebrow-word">${html('Meet')}</span> <span class="new-eyebrow-word">Klex Bots</span></p>
        <h1 id="new-hero-title">${html('AI teammates for your business.')}</h1>
        <p class="new-description">${html('Klex Bots work with their own identities and computers in the tools your team already uses.')}</p>
        <div class="new-hero-actions">
          <a class="new-hero-cta ${buttonVariants({ size: 'lg' })}" data-slot="button" href="https://cloud.klex.bot">${html('Create a Klex Bot')}</a>
          <a class="new-hero-producthunt" href="https://www.producthunt.com/products/klex-bots/reviews/new?utm_campaign=badge-product_review&amp;utm_medium=badge&amp;utm_source=badge-klex-bots" target="_blank" rel="noopener noreferrer">
            <img src="https://api.producthunt.com/widgets/embed-image/v1/product_review.svg?product_id=1412794&amp;theme=neutral" alt="Klex Bots - Open Source AI Teammates for your Business | Product Hunt" width="250" height="54" />
          </a>
        </div>
        <div class="new-hero-mount"></div>
        ${testimonialsMarkup}
      </section>
`;

export function mountHero() {
  const hero = document.querySelector<HTMLElement>('.new-hero');
  const host = document.querySelector<HTMLDivElement>('.new-hero-mount');
  if (!hero || !host) throw new Error('The hero container is missing.');

  let startTeam = () => {};
  const entrance = new Promise<void>((resolve) => {
    startTeam = resolve;
  });
  let disposed = false;
  let disposeTeam = () => {};
  let disposeTestimonials = () => {};
  const mountTeam = () => {
    disposeTeam = mountHeroTeam(host, entrance);
  };
  // The team stands above the testimonials, so without prerendered cards it
  // waits for them instead of jumping up once they arrive.
  const prerendered = !!hero.querySelector('.new-testimonials-mount')
    ?.firstChild;
  if (prerendered) mountTeam();
  import('../testimonials')
    .then(({ mountTestimonials }) => {
      if (disposed) return;
      flushSync(() => {
        disposeTestimonials = mountTestimonials();
      });
    })
    .catch((error) => console.error('Could not load the testimonials', error))
    .finally(() => {
      if (!disposed && !prerendered) mountTeam();
    });
  const disposeIntro = playHeroIntro(hero, startTeam);
  return () => {
    disposed = true;
    disposeIntro();
    disposeTeam();
    disposeTestimonials();
  };
}
