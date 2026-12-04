import './use-cases.css';

import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react';

import { Button } from '@stagewise/ui';
import { IconGithub } from '@stagewise/ui/icons/nucleo/social-media/IconGithub.tsx';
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
   * The quote was written by us, not said or confirmed by the customer. Draft
   * cards show a visible "Draft" badge.
   * TODO(KLEX-116): get customer sign-off, then remove `draft`.
   */
  draft?: true;
};

const logo = (src: string) => <img src={`/connectors/${src}.svg`} alt="" />;

const apps = {
  slack: { name: 'Slack', icon: <IconSlack /> },
  teams: { name: 'Microsoft Teams', icon: logo('teams') },
  gmail: { name: 'Gmail', icon: logo('gmail') },
  outlook: { name: 'Outlook', icon: logo('outlook') },
  github: { name: 'GitHub', icon: <IconGithub /> },
  shopify: { name: 'Shopify', icon: logo('shopify') },
  hubspot: { name: 'HubSpot', icon: logo('hubspot') },
  sheets: { name: 'Google Sheets', icon: logo('googlesheets') },
  calendar: { name: 'Google Calendar', icon: logo('googlecalendar') },
  notion: { name: 'Notion', icon: logo('notion') },
};

type App = keyof typeof apps;

/** Back to front; each card peeks out above the next one. */
// Clockwise only: it lifts each card's left edge, where its app name sits.
const fanTilts = ['4.5deg', '2.5deg', '1deg'];

function Frame({
  app,
  place,
  behind = [],
  children,
}: {
  app: App;
  place: string;
  /** Other apps the bot works in, fanned out behind the front window. */
  behind?: App[];
  children: ReactNode;
}) {
  const tilts = fanTilts.slice(-behind.length);
  return (
    <div className="use-case-stack">
      {behind.map((key, index) => (
        <p
          className="use-case-fan"
          key={key}
          style={
            {
              '--depth': behind.length - index,
              '--tilt': tilts[index],
            } as CSSProperties
          }
        >
          <span className="use-case-frame-icon">{apps[key].icon}</span>
          {apps[key].name}
        </p>
      ))}
      <div className="use-case-frame">
        <p className="use-case-frame-bar">
          <span className="use-case-frame-icon">{apps[app].icon}</span>
          {apps[app].name}
          <span className="use-case-frame-place">{place}</span>
        </p>
        <div className="use-case-frame-body">{children}</div>
      </div>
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
  /** The use case is confirmed by Julian (KLEX-116); the quote may still be a draft. */
  confirmed?: true;
  role: string;
  job: string;
  customer: Customer;
  visual: ReactNode;
}[] = [
  {
    look: 'onboarding',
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
      <Frame
        app="slack"
        place="#onboarding"
        behind={['notion', 'sheets', 'gmail']}
      >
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
              '4 railcars have two different owners. I’ve asked their yard manager.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'sales',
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
      <Frame
        app="slack"
        place="#sales"
        behind={['calendar', 'gmail', 'hubspot']}
      >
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
              'Next demo: Thursday 10:00 with the Head of Accounting at an SAP manufacturer.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'service',
    confirmed: true,
    role: 'E-commerce Analyst',
    job: 'Watches Shopify sales and stock and flags reorders.',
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
        'Our bot keeps an eye on Shopify for us and tells the team in Teams what to reorder before anything sells out.',
      draft: true,
    },
    visual: (
      <Frame
        app="teams"
        place={t('Operations')}
        behind={['outlook', 'shopify']}
      >
        <Post look="service" name="Mina" time="8:00">
          <p>{t('Shopify, last 7 days:')}</p>
          <dl className="use-case-metrics">
            <div>
              <dt>{t('Orders')}</dt>
              <dd>412</dd>
            </div>
            <div>
              <dt>{t('Revenue')}</dt>
              <dd data-trend="up">+18% ↑</dd>
            </div>
            <div>
              <dt>{t('Stock left')}</dt>
              <dd>{t('6 days')}</dd>
            </div>
          </dl>
          <p>
            {t(
              'Cup Wunder Curry sells out in 6 days. Reorder 1,200 cups by Thursday.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'students',
    confirmed: true,
    role: 'Support Engineer',
    job: 'Turns support emails into root-caused GitHub issues.',
    customer: {
      company: 'UniStudents',
      logo: { src: '/customers/unistudents-logo.svg', width: 403, height: 75 },
      person: 'Nikos Sklavounos',
      title: 'Co-founder & CEO',
      photo: '/customers/nikos-sklavounos.webp',
      quote:
        'When something breaks, students email us. By the time we look, our bot has filed the GitHub issue with the root cause.',
      draft: true,
    },
    visual: (
      <Frame app="github" place={t('Issues')} behind={['slack', 'gmail']}>
        <Post look="students" name="ari-klex" time={t('5 min ago')}>
          <p className="use-case-issue-title">
            {t('Grades stopped syncing for one university')}
          </p>
          <p className="use-case-labels">
            <span>bug</span>
            <span>{t('31 support emails')}</span>
          </p>
          <p>
            {t(
              'Root cause: the portal moved its login to a new SSO page, so the sync times out.',
            )}
          </p>
          <p className="use-case-attachment">grades/sync/login.ts</p>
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
          <span className="use-case-bot-avatar" aria-hidden="true">
            <ProgressiveMascot
              snapshot={`use-case-${useCase.look}`}
              {...useCaseLooks[useCase.look]}
              size={40}
              layout="avatar"
              idle={false}
            />
          </span>
          <div className="use-case-role">
            <div className="use-case-title">
              <h3 id={id}>{t(useCase.role)}</h3>
              {customer.draft && (
                <span
                  className="use-case-badge"
                  title={
                    useCase.confirmed
                      ? t(
                          'The quote is a draft awaiting the customer’s approval.',
                        )
                      : t(
                          'Quote and use case are drafts awaiting the customer’s approval.',
                        )
                  }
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
  useEffect(() => {
    if (track.current) return loopCarousel(track.current);
  }, []);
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
