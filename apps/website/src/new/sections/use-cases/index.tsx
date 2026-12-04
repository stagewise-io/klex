import './use-cases.css';

import { type ReactNode, useEffect, useRef } from 'react';

import { Button } from '@stagewise/ui';
import { IconSlack } from '@stagewise/ui/icons/provider/IconSlack.tsx';

import { html, t } from '@/i18n';

import { useCaseLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { ProgressiveMascot } from '../../static-mascot';
import { loopCarousel } from './carousel';

export const useCasesMarkup = `
  <section class="new-use-cases" id="use-cases" aria-label="${html('Use cases')}">
    <div class="new-use-cases-mount"></div>
  </section>
`;

type Look = keyof typeof useCaseLooks;

type Customer = {
  company: string;
  logo: { src: string; width: number; height: number };
  person: string;
  title: string;
  photo: string;
  quote: string;
  /**
   * The quote and use case were written by us, not said or confirmed by the
   * customer. Draft cards show a visible "Draft" badge.
   * TODO(KLEX-116): get customer sign-off, then remove `draft`.
   */
  draft?: true;
};

const apps = {
  slack: { name: 'Slack', icon: <IconSlack /> },
  gmail: { name: 'Gmail', icon: <img src="/connectors/gmail.svg" alt="" /> },
};

function Frame({
  app,
  place,
  children,
}: {
  app: keyof typeof apps;
  place: string;
  children: ReactNode;
}) {
  return (
    <div className="use-case-frame">
      <p className="use-case-frame-bar">
        <span className="use-case-frame-icon">{apps[app].icon}</span>
        {apps[app].name}
        <span className="use-case-frame-place">{place}</span>
      </p>
      <div className="use-case-frame-body">{children}</div>
    </div>
  );
}

function Post({
  look,
  name,
  time,
  children,
}: {
  look?: Look;
  name: string;
  time: string;
  children: ReactNode;
}) {
  return (
    <div className="use-case-post">
      <span className="use-case-post-avatar" aria-hidden="true">
        {look ? (
          <ProgressiveMascot
            snapshot={`use-case-${look}`}
            {...useCaseLooks[look]}
            size={26}
            layout="avatar"
            idle={false}
          />
        ) : (
          name[0]
        )}
      </span>
      <div>
        <p className="use-case-post-meta">
          <strong>{name}</strong>
          {look && <span className="use-case-post-app">{t('Bot')}</span>}
          <time>{time}</time>
        </p>
        {children}
      </div>
    </div>
  );
}

const useCases: {
  look: Look;
  /** Draft first names, like the quotes; must match the bot's name in `visual`. */
  bot: string;
  role: string;
  job: string;
  customer: Customer;
  visual: ReactNode;
}[] = [
  {
    look: 'onboarding',
    bot: 'Rhea',
    role: 'Implementation Specialist',
    job: 'Imports new terminal data and chases every mismatch.',
    customer: {
      company: 'Rebulk',
      logo: { src: '/customers/rebulk-logo.webp', width: 360, height: 88 },
      person: 'Cole Robertson',
      title: 'Co-founder & CTO',
      photo: '/customers/cole-robertson.webp',
      quote:
        'Every new terminal used to cost us a week of spreadsheet cleanup. Now our bot does it, and our engineers stay on the product.',
      draft: true,
    },
    visual: (
      <Frame app="slack" place="#onboarding">
        <Post look="onboarding" name="Rhea" time="16:45">
          <p>{t('New terminal import is done:')}</p>
          <dl className="use-case-metrics">
            <div>
              <dt>{t('Railcars')}</dt>
              <dd>1,284</dd>
            </div>
            <div>
              <dt>{t('Customers')}</dt>
              <dd>37</dd>
            </div>
            <div>
              <dt>{t('Rate sheets')}</dt>
              <dd>12</dd>
            </div>
          </dl>
          <p>
            {t(
              '4 railcars are listed with two different owners. I emailed their yard manager and will fix them when they reply.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'sales',
    bot: 'Theo',
    role: 'Sales Development Rep',
    job: 'Finds finance leads, emails them, and books demos.',
    customer: {
      company: 'kontori',
      logo: { src: '/customers/kontori-logo.svg', width: 447, height: 115 },
      person: 'Marcel Banmann',
      title: 'Co-founder & CEO',
      photo: '/customers/marcel-banmann.webp',
      quote:
        'We build an AI agent for accounting, so of course a bot runs our pipeline too. It books demos while we build.',
      draft: true,
    },
    visual: (
      <Frame app="slack" place="#sales">
        <Post look="sales" name="Theo" time={t('Fri')}>
          <p>{t('Pipeline this week:')}</p>
          <dl className="use-case-metrics">
            <div>
              <dt>{t('Researched')}</dt>
              <dd>48</dd>
            </div>
            <div>
              <dt>{t('Replies')}</dt>
              <dd>9</dd>
            </div>
            <div>
              <dt>{t('Demos')}</dt>
              <dd data-trend="up">3 ↑</dd>
            </div>
          </dl>
          <p>
            {t(
              'Next: Thursday 10:00 with the Head of Accounting at a manufacturer on SAP S/4HANA. Her briefing is in the invite.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'service',
    bot: 'Mina',
    role: 'Customer Service',
    job: 'Answers every shop email in the brand’s own voice.',
    customer: {
      company: 'Miss Mineva’s',
      logo: {
        src: '/customers/miss-minevas-logo.webp',
        width: 360,
        height: 59,
      },
      person: 'Minever Zevker',
      title: 'Founder & CEO',
      photo: '/customers/minever-zevker.webp',
      quote:
        'After the show, our inbox exploded overnight. Our Klex Bot answered everyone in our tone, and I could stay with production.',
      draft: true,
    },
    visual: (
      <Frame app="gmail" place={t('Inbox')}>
        <Post name="Lena" time="22:13">
          <p>{t('Where can I buy Cup Wunder near Bielefeld?')}</p>
        </Post>
        <Post look="service" name="Mina" time="22:14">
          <p>
            {t(
              'Hi Lena, great choice! Here are the three stores closest to you that carry it. If you’d rather order online, here’s the shop link.',
            )}
          </p>
          <p className="use-case-attachment">{t('3 stores near Bielefeld')}</p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'students',
    bot: 'Ari',
    role: 'Student Support',
    job: 'Answers students 24/7 and flags broken grade syncs.',
    customer: {
      company: 'UniStudents',
      logo: { src: '/customers/unistudents-logo.svg', width: 403, height: 75 },
      person: 'Nikos Sklavounos',
      title: 'Co-founder & CEO',
      photo: '/customers/nikos-sklavounos.webp',
      quote:
        'Students expect answers at 2 a.m. in exam season. Now they get them, and we hear about broken university portals before the reviews do.',
      draft: true,
    },
    visual: (
      <Frame app="slack" place="#support">
        <Post look="students" name="Ari" time="7:30">
          <p>{t('Overnight: 214 student messages answered.')}</p>
          <ul className="use-case-list">
            <li>
              {t(
                '31 report missing grades from one university. Filed ENG-219 with sample accounts.',
              )}
            </li>
            <li>{t('12 asked about internships. Sent the new listings.')}</li>
            <li>{t('4 need a human. Assigned to Nick.')}</li>
          </ul>
        </Post>
      </Frame>
    ),
  },
];

function Testimonial({ customer }: { customer: Customer }) {
  return (
    <figure className="use-case-quote">
      <blockquote>“{t(customer.quote)}”</blockquote>
      <figcaption>
        <img
          className="use-case-quote-photo"
          src={customer.photo}
          alt=""
          width={160}
          height={160}
          loading="lazy"
          decoding="async"
        />
        <span className="use-case-quote-person">
          <strong>{customer.person}</strong>
          <span>
            {t(customer.title)}, {customer.company}
          </span>
        </span>
        <img
          className="use-case-logo"
          src={customer.logo.src}
          alt={customer.company}
          width={customer.logo.width}
          height={customer.logo.height}
          loading="lazy"
          decoding="async"
        />
      </figcaption>
    </figure>
  );
}

function UseCaseCard({
  useCase,
  primary,
}: {
  useCase: (typeof useCases)[number];
  primary: boolean;
}) {
  const id = primary ? `use-case-${useCase.look}` : undefined;
  const { customer } = useCase;
  return (
    <article aria-labelledby={id}>
      <div className="use-case-visual">{useCase.visual}</div>
      <div className="use-case-text">
        <header className="use-case-head">
          <div className="use-case-bot">
            <span className="use-case-bot-avatar" aria-hidden="true">
              <ProgressiveMascot
                snapshot={`use-case-${useCase.look}`}
                {...useCaseLooks[useCase.look]}
                size={40}
                layout="avatar"
                idle={false}
              />
            </span>
            <span className="use-case-bot-name">{useCase.bot}</span>
          </div>
          <div className="use-case-role">
            <div className="use-case-title">
              <h3 id={id}>{t(useCase.role)}</h3>
              {customer.draft && (
                <span
                  className="use-case-badge"
                  title={t(
                    'Quote and use case are drafts awaiting the customer’s approval.',
                  )}
                >
                  {t('Draft')}
                </span>
              )}
            </div>
            <p className="use-case-job">{t(useCase.job)}</p>
          </div>
        </header>
        <Testimonial customer={customer} />
      </div>
    </article>
  );
}

export function UseCases() {
  const track = useRef<HTMLUListElement>(null);
  useEffect(() => track.current && loopCarousel(track.current), []);
  return (
    <>
      {/* Three copies let the loop wrap invisibly; the middle one is the real list. */}
      <ul
        ref={track}
        className="use-cases-track"
        aria-label={t('Use cases')}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the scroller needs focus for arrow-key scrolling.
        tabIndex={0}
      >
        {[0, 1, 2].flatMap((copy) =>
          useCases.map((useCase) => (
            <li
              className="use-case"
              key={`${copy}-${useCase.look}`}
              aria-hidden={copy === 1 ? undefined : true}
              inert={copy !== 1}
            >
              <UseCaseCard useCase={useCase} primary={copy === 1} />
            </li>
          )),
        )}
      </ul>
      <aside className="use-cases-prompt" aria-labelledby="use-cases-prompt">
        <p id="use-cases-prompt" className="use-cases-prompt-title">
          {t('Which job would you hand off if hiring were free?')}
        </p>
        <p className="use-cases-prompt-text">
          {t(
            'Brief a Klex Bot the way you’d brief a new hire, connect the tools it needs, and let it take it from there.',
          )}
        </p>
        <Button
          size="lg"
          className="rounded-full px-4"
          nativeButton={false}
          role="link"
          render={<a href="https://cloud.klex.bot" />}
        >
          {t('Create a Klex Bot')}
        </Button>
      </aside>
    </>
  );
}

export const mountUseCases = () => mountIsland('use-cases', <UseCases />);
