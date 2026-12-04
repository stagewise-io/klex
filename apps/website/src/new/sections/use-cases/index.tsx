import './use-cases.css';

import { type ReactNode, useEffect, useRef } from 'react';

import { Button } from '@stagewise/ui';
import { IconGithub } from '@stagewise/ui/icons/nucleo/social-media/IconGithub.tsx';
import { IconDiscord } from '@stagewise/ui/icons/provider/IconDiscord.tsx';
import { IconLinear } from '@stagewise/ui/icons/provider/IconLinear.tsx';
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

/** Set only with the customer's approval; until then the slot stays visibly empty. */
type Customer = {
  company: string;
  logo: string;
  person: string;
  title: string;
  photo: string;
  quote: string;
};

const apps = {
  slack: { name: 'Slack', icon: <IconSlack /> },
  github: { name: 'GitHub', icon: <IconGithub /> },
  linear: { name: 'Linear', icon: <IconLinear /> },
  discord: { name: 'Discord', icon: <IconDiscord /> },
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
  role: string;
  team: string;
  job: string;
  whyNot: string;
  customer?: Customer;
  visual: ReactNode;
}[] = [
  {
    look: 'marketer',
    role: 'Performance Marketer',
    team: 'Marketing',
    job: 'Checks Meta ad spend every morning, pauses what burns budget, and drafts new variants.',
    whyNot:
      'ChatGPT would need you to export the data and ask, every single day.',
    visual: (
      <Frame app="slack" place="#marketing">
        <Post look="marketer" name="Mara" time="8:02">
          <p>{t('Morning report for Meta Ads, yesterday:')}</p>
          <dl className="use-case-metrics">
            <div>
              <dt>{t('Spend')}</dt>
              <dd>€1,240</dd>
            </div>
            <div>
              <dt>ROAS</dt>
              <dd>3.4×</dd>
            </div>
            <div>
              <dt>CPA</dt>
              <dd data-trend="down">€18 ↓</dd>
            </div>
          </dl>
          <p>
            {t(
              'Paused 2 ad sets that spent €310 without a sale. 3 new variants are ready for your review.',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'qa',
    role: 'QA Engineer',
    team: 'Engineering',
    job: 'Tests every pull request in a real browser, files bugs, and retests the fix.',
    whyNot:
      'Claude Code helps the author. This is the second pair of eyes nobody had time for.',
    visual: (
      <Frame app="github" place="#482 Checkout redesign">
        <Post look="qa" name="jeff-klex" time={t('2 min ago')}>
          <p className="use-case-status">{t('Changes requested')}</p>
          <p>
            {t(
              'The Pay button does nothing in Safari. Steps: add any item, open the cart, press Pay.',
            )}
          </p>
          <p className="use-case-attachment">safari-checkout.mp4</p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'pm',
    role: 'Product Manager',
    team: 'Product',
    job: 'Turns bug reports and requests in Slack into clear, deduplicated Linear tickets.',
    whyNot:
      'It has to be in the channel when the message arrives, not when someone remembers.',
    visual: (
      <Frame app="linear" place="Bugs">
        <div className="use-case-ticket">
          <p className="use-case-ticket-id">BUG-412</p>
          <p className="use-case-ticket-title">
            {t('CSV export fails for files over 10 MB')}
          </p>
          <p className="use-case-ticket-labels">
            <span>{t('High priority')}</span>
            <span>{t('Exports')}</span>
          </p>
          <p className="use-case-ticket-note">
            {t(
              'Created by Kristine from 3 Slack reports. Merged 2 duplicates and assigned to Jonathan.',
            )}
          </p>
        </div>
      </Frame>
    ),
  },
  {
    look: 'support',
    role: 'Community Support',
    team: 'Support',
    job: 'Answers your community from the docs around the clock and escalates the rest.',
    whyNot: 'Your customers can’t talk to your ChatGPT.',
    visual: (
      <Frame app="discord" place="#help">
        <Post name="ana_dev" time="3:14">
          <p>{t('How do I rotate my API key without downtime?')}</p>
        </Post>
        <Post look="support" name="Sky" time="3:14">
          <p>
            {t(
              'Create a second key, deploy it, then revoke the old one. Here’s the guide: docs/api-keys#rotate',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'recruiting',
    role: 'Recruiting Coordinator',
    team: 'Operations',
    job: 'Screens every application against the role and books interviews with the shortlist.',
    whyNot: 'It needs its own inbox and calendar, not yours.',
    visual: (
      <Frame app="slack" place="#hiring">
        <Post look="recruiting" name="Monica" time={t('Fri')}>
          <p>{t('Product Designer: 41 applications this week.')}</p>
          <ul className="use-case-list">
            <li>{t('3 match the role. Interviews booked for Tue and Wed.')}</li>
            <li>
              {t('5 asked about remote work. Answered from the handbook.')}
            </li>
            <li>{t('33 declined with a personal note.')}</li>
          </ul>
        </Post>
      </Frame>
    ),
  },
  {
    look: 'marketplace',
    role: 'Marketplace Manager',
    team: 'E-commerce',
    job: 'Watches stock, prices, and reviews on your marketplaces and acts before it costs sales.',
    whyNot: 'Nobody is prompting ChatGPT at 3 a.m. when a bestseller runs out.',
    visual: (
      <Frame app="slack" place="#ecommerce">
        <Post look="marketplace" name="Pia" time="6:40">
          <p>{t('Bamboo Cutting Board will sell out in 4 days.')}</p>
          <p className="use-case-stock">
            <span style={{ width: '18%' }} />
          </p>
          <p>
            {t(
              'I drafted a reorder for 600 units. Want me to send it to the supplier?',
            )}
          </p>
        </Post>
      </Frame>
    ),
  },
];

function Testimonial({ customer }: { customer?: Customer }) {
  if (!customer)
    return (
      <figure className="use-case-quote" data-placeholder>
        <blockquote>{t('Customer quote coming soon.')}</blockquote>
        <figcaption>
          <span className="use-case-quote-photo" aria-hidden="true" />
          <span className="use-case-quote-person">
            <strong>{t('Customer name')}</strong>
            <span>{t('Title, Company')}</span>
          </span>
          <span className="use-case-quote-logo">{t('Logo')}</span>
        </figcaption>
      </figure>
    );
  return (
    <figure className="use-case-quote">
      <blockquote>“{customer.quote}”</blockquote>
      <figcaption>
        <img className="use-case-quote-photo" src={customer.photo} alt="" />
        <span className="use-case-quote-person">
          <strong>{customer.person}</strong>
          <span>
            {customer.title}, {customer.company}
          </span>
        </span>
        <img
          className="use-case-quote-logo"
          src={customer.logo}
          alt={customer.company}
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
  return (
    <article aria-labelledby={id}>
      <div className="use-case-visual">{useCase.visual}</div>
      <div className="use-case-text">
        <header className="use-case-head">
          <h3 id={id}>
            {t(useCase.role)}
            <span className="use-case-team">{t(useCase.team)}</span>
          </h3>
          {!useCase.customer && (
            <span
              className="use-case-badge"
              title={t('An illustrative example, not a customer story.')}
            >
              {t('Example')}
            </span>
          )}
        </header>
        <p className="use-case-job">{t(useCase.job)}</p>
        <Testimonial customer={useCase.customer} />
        <p className="use-case-why">
          <strong>{t('Why not just ChatGPT?')}</strong> {t(useCase.whyNot)}
        </p>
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
