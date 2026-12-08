import './testimonials.css';

import { useEffect, useRef, useState } from 'react';

import { type Message, t } from '@/i18n';

import type { testimonialLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { StaticMascot } from '../../static-mascot';
import { copiesNeeded, loopCarousel } from './carousel';

/**
 * TODO(KLEX-116): the quotes are our wording of each customer's real usage
 * and still need their sign-off.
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
      'Our bots work our Shopify store with us: analytics, product data, competitor moves. We brief them in Teams, they get it done.',
  },
  {
    bot: 'kontori',
    company: 'kontori',
    logo: { src: '/customers/kontori-logo.svg', width: 447, height: 115 },
    person: 'Marcel Banmann',
    photo: '/customers/marcel-banmann.webp',
    quote:
      'I drop a name into Attio, our bot does the research. When an idea hits, I just call it and talk it through.',
  },
  // Rebulk is hidden until Cole signs off on the quote; uncomment to show it.
  // {
  //   bot: 'rebulk',
  //   company: 'Rebulk',
  //   logo: { src: '/customers/rebulk-logo.webp', width: 360, height: 88 },
  //   person: 'Cole Robertson',
  //   photo: '/customers/cole-robertson.webp',
  //   quote:
  //     'Our bot runs our coding agents on cloud machines. It picks up our T3 threads and keeps every one up to date and working.',
  // },
  {
    bot: 'stagewise',
    company: 'stagewise',
    logo: { src: '/customers/stagewise-logo.svg', width: 591, height: 120 },
    person: 'Julian Götze',
    photo: '/customers/julian-goetze.webp',
    quote:
      'We run stagewise on Klex Bots. Go-to-market, support, marketing, coding, product management: every part of the company.',
  },
];

// The prerendered count; wide tracks get more copies once they are measured.
const initialCopies = 5;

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
  const [copyCount, setCopyCount] = useState(initialCopies);
  const copies = Array.from({ length: copyCount }, (_, copy) => copy);
  const realCopy = Math.floor(copyCount / 2);
  useEffect(() => {
    const element = track.current;
    if (!element) return;
    const dispose = loopCarousel(
      element,
      testimonials.length,
      'var(--page-inline)',
    );
    const grow = () =>
      setCopyCount((count) =>
        Math.max(count, copiesNeeded(element, testimonials.length)),
      );
    const resize = new ResizeObserver(grow);
    resize.observe(element);
    return () => {
      resize.disconnect();
      dispose();
    };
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
