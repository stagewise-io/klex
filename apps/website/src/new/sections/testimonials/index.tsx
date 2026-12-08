import './testimonials.css';

import { useEffect, useRef } from 'react';

import { type Message, t } from '@/i18n';

import type { testimonialLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { StaticMascot } from '../../static-mascot';
import { loopCarousel } from './carousel';

/**
 * TODO(KLEX-116): the quotes are drafts written by us and still need each
 * customer's sign-off.
 */
const testimonials: {
  bot: keyof typeof testimonialLooks;
  company: string;
  logo: { src: string; width: number; height: number };
  person: string;
  photo: string;
  quote: Message;
}[] = [
  {
    bot: 'miss-minevas',
    company: 'Miss Mineva’s',
    logo: { src: '/customers/miss-minevas-logo.webp', width: 360, height: 59 },
    person: 'Minever Zevker',
    photo: '/customers/minever-zevker.webp',
    quote:
      'Our bot keeps an eye on Shopify for us and tells the team in Teams what to reorder before anything sells out.',
  },
  {
    bot: 'kontori',
    company: 'kontori',
    logo: { src: '/customers/kontori-logo.svg', width: 447, height: 115 },
    person: 'Marcel Banmann',
    photo: '/customers/marcel-banmann.webp',
    quote:
      'We build an AI agent for accounting, so of course a bot runs our pipeline too. It books demos while we build.',
  },
  {
    bot: 'rebulk',
    company: 'Rebulk',
    logo: { src: '/customers/rebulk-logo.webp', width: 360, height: 88 },
    person: 'Cole Robertson',
    photo: '/customers/cole-robertson.webp',
    quote:
      'Every new terminal used to cost us a week of spreadsheet cleanup. Now our bot does it, and our engineers stay on the product.',
  },
];

// The loop needs the track to be at most half as wide as all copies together.
const copies = [0, 1, 2, 3, 4];
const realCopy = Math.floor(copies.length / 2);

function Testimonial({
  testimonial,
}: {
  testimonial: (typeof testimonials)[number];
}) {
  return (
    <figure className="new-testimonial">
      <div className="new-testimonial-head">
        <span className="new-testimonial-mascot" aria-hidden="true">
          <StaticMascot name={`testimonial-${testimonial.bot}`} size={40} />
        </span>
        <img
          className="new-testimonial-logo"
          src={testimonial.logo.src}
          alt={testimonial.company}
          width={testimonial.logo.width}
          height={testimonial.logo.height}
          loading="lazy"
          decoding="async"
        />
      </div>
      {/* Untranslated quotes stay English, also on right-to-left pages. */}
      <blockquote dir="auto">“{t(testimonial.quote)}”</blockquote>
      <figcaption>
        <img
          className="new-testimonial-photo"
          src={testimonial.photo}
          alt=""
          width={160}
          height={160}
          loading="lazy"
          decoding="async"
        />
        {testimonial.person}
      </figcaption>
    </figure>
  );
}

export function Testimonials() {
  const track = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (track.current)
      return loopCarousel(track.current, copies.length, 'var(--page-inline)');
  }, []);
  return (
    <ul
      ref={track}
      className="new-testimonials-track"
      aria-label={t('What customers say about their Klex Bots')}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the scroller needs focus for arrow-key scrolling.
      tabIndex={0}
    >
      {/* Only the middle copy is exposed; the others let the loop wrap invisibly. */}
      {copies.flatMap((copy) =>
        testimonials.map((testimonial) => (
          <li
            className="new-testimonials-item"
            key={`${copy}-${testimonial.bot}`}
            aria-hidden={copy === realCopy ? undefined : true}
            inert={copy !== realCopy}
          >
            <Testimonial testimonial={testimonial} />
          </li>
        )),
      )}
    </ul>
  );
}

export const mountTestimonials = () =>
  mountIsland('testimonials', <Testimonials />);
