import './use-cases.css';

import { useEffect, useRef } from 'react';

import { Button } from '@stagewise/ui';

import { html, type Message, t } from '@/i18n';

import { useCaseLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { ProgressiveMascot } from '../../static-mascot';
import { AppStack, type AppWindow } from './app-stack';
import { loopCarousel } from './carousel';
import { Email, type Look, Note, Post, Table } from './mockups';

export const useCasesMarkup = `
  <section class="new-use-cases" id="use-cases" aria-label="${html('Use cases')}">
    <div class="new-use-cases-mount"></div>
  </section>
`;

type Customer = {
  company: string;
  logo: { src: string; width: number; height: number };
  person: string;
  title: Message;
  photo: string;
  quote: Message;
  /**
   * The quote was written by us, not said or confirmed by the customer. Draft
   * cards show a visible "Draft" badge.
   * TODO(KLEX-116): get customer sign-off, then remove `draft`.
   */
  draft?: true;
};

const useCases: {
  look: Look;
  /** The use case is confirmed by Julian (KLEX-116); the quote may still be a draft. */
  confirmed?: true;
  role: Message;
  job: Message;
  customer: Customer;
  /** The first window is in front; the rest fan out behind it, nearest first. */
  windows: AppWindow[];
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
    windows: [
      {
        app: 'slack',
        place: '#onboarding',
        body: (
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
        ),
      },
      {
        app: 'gmail',
        place: t('Sent'),
        body: (
          <Email
            to={t('Yard manager')}
            subject={t('4 railcars with two owners')}
          >
            <p>
              {t(
                'Hi Dana, while importing your railcars I found 4 listed under two owners, for example KLXX 290114. Which owner should we use?',
              )}
            </p>
            <Note>{t('Sent by Rhea, 16:44')}</Note>
          </Email>
        ),
      },
      {
        app: 'sheets',
        place: t('Rate sheet'),
        body: (
          <>
            <Table
              head={[t('Commodity'), t('Unit'), t('Rate')]}
              rows={[
                { cells: [t('Corn'), t('ton'), '$4.10'] },
                { cells: [t('Soybeans'), t('ton'), '$4.35'] },
                {
                  cells: [t('Fertilizer'), t('ton'), t('Missing')],
                  flag: true,
                },
              ]}
            />
            <Note>
              {t('Rhea: the fertilizer rate is missing. Asked the customer.')}
            </Note>
          </>
        ),
      },
      {
        app: 'notion',
        place: t('Terminal onboarding'),
        body: (
          <>
            <ul className="use-case-checklist">
              <li data-done>{t('Railcars imported (1,284)')}</li>
              <li data-done>{t('Customers imported (37)')}</li>
              <li data-done>{t('Rate sheets mapped (12)')}</li>
              <li>{t('Resolve 4 railcar owner conflicts')}</li>
            </ul>
            <Note>{t('Updated by Rhea, 16:45')}</Note>
          </>
        ),
      },
    ],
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
    windows: [
      {
        app: 'slack',
        place: '#sales',
        body: (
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
        ),
      },
      {
        app: 'hubspot',
        place: t('Deals'),
        body: (
          <>
            <p className="use-case-issue-title">
              {t('Manufacturer on SAP S/4HANA')}
            </p>
            <dl className="use-case-fields">
              <dt>{t('Stage')}</dt>
              <dd>
                <span className="use-case-pill">{t('Demo booked')}</span>
              </dd>
              <dt>{t('Contact')}</dt>
              <dd>{t('Head of Accounting')}</dd>
              <dt>{t('Volume')}</dt>
              <dd>{t('4,000 invoices a month')}</dd>
            </dl>
            <Note>{t('Updated by Theo, Fri')}</Note>
          </>
        ),
      },
      {
        app: 'gmail',
        place: t('Sent'),
        body: (
          <Email
            to={t('Head of Accounting')}
            subject={t('4,000 invoices a month, matched automatically?')}
          >
            <p>
              {t(
                'Hi Ms. Weber, kontori matches supplier invoices against orders and goods receipts in SAP. Worth 30 minutes on Thursday?',
              )}
            </p>
            <Note>{t('Sent by Theo, Tue')}</Note>
          </Email>
        ),
      },
      {
        app: 'calendar',
        place: t('Thursday'),
        body: (
          <div className="use-case-event">
            <p className="use-case-event-time">10:00 – 10:30</p>
            <div>
              <p className="use-case-issue-title">{t('kontori demo')}</p>
              <p>{t('Head of Accounting, kontori founders')}</p>
              <p className="use-case-attachment">{t('Briefing.pdf')}</p>
            </div>
          </div>
        ),
      },
    ],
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
    windows: [
      {
        app: 'teams',
        place: t('Operations'),
        body: (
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
        ),
      },
      {
        app: 'shopify',
        place: t('Inventory'),
        body: (
          <>
            <Table
              head={[t('Product'), t('In stock'), t('Sells out in')]}
              rows={[
                {
                  cells: ['Cup Wunder Curry', '210', t('6 days')],
                  flag: true,
                },
                { cells: ['Cup Wunder Dal', '860', t('19 days')] },
                { cells: ['Suppenwunder Tomate', '1,480', t('31 days')] },
              ]}
            />
            <Note>{t('Checked by Mina, 8:00')}</Note>
          </>
        ),
      },
      {
        app: 'outlook',
        place: t('Drafts'),
        body: (
          <Email
            to={t('Supplier')}
            subject={t('Reorder: 1,200 Cup Wunder Curry')}
          >
            <p>
              {t(
                'Hello, we’d like to reorder 1,200 cups of Cup Wunder Curry for delivery by next Friday. Please confirm the date.',
              )}
            </p>
            <Note>{t('Drafted by Mina, waiting for approval in Teams')}</Note>
          </Email>
        ),
      },
    ],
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
    windows: [
      {
        app: 'github',
        place: t('Issues'),
        body: (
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
        ),
      },
      {
        app: 'gmail',
        place: t('Support'),
        body: (
          <>
            <ul className="use-case-inbox">
              <li>
                <strong>Eleni K.</strong> {t('My grades disappeared')}
              </li>
              <li>
                <strong>Giorgos P.</strong> Δεν εμφανίζονται οι βαθμοί μου
              </li>
              <li>
                <strong>Maria S.</strong>{' '}
                {t('Grades not syncing since this morning')}
              </li>
            </ul>
            <Note>{t('Read by Ari: 31 emails about the same problem')}</Note>
          </>
        ),
      },
      {
        app: 'slack',
        place: '#engineering',
        body: (
          <Post look="students" name="Ari" time="6:52">
            <p>
              {t(
                'Filed #219: grades stopped syncing for one university at 06:10. The root cause and the file to fix are in the issue.',
              )}
            </p>
            <p>{t('I told the 31 students we’re on it.')}</p>
          </Post>
        ),
      },
    ],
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
      <div className="use-case-visual">
        <AppStack windows={useCase.windows} />
      </div>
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
