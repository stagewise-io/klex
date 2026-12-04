import './cta.css';

import { buttonVariants } from '@stagewise/ui';

import { html } from '@/i18n';

export const ctaMarkup = `
  <section class="new-cta" id="try" aria-labelledby="cta-title">
    <h2 id="cta-title">${html('We promise we’ll find use cases in <2 min!')}</h2>
    <a class="new-cta-button ${buttonVariants({ size: 'lg' })}" data-slot="button" href="https://cloud.klex.bot">${html('Try a Klex Bot')}</a>
  </section>
`;
