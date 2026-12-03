import './use-cases.css';

import { Button } from '@stagewise/ui';

import { t } from '@/i18n';

import { useCaseLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { ProgressiveMascot } from '../../static-mascot';

export const useCasesMarkup = `
  <section class="new-use-cases" id="use-cases" aria-labelledby="use-cases-title">
    <div class="new-use-cases-mount"></div>
  </section>
`;

// Until a customer approves being named, every case stays labelled "Example".
const useCases = [
  {
    look: 'marketer',
    role: 'Performance Marketer',
    team: 'Marketing',
    when: 'Every morning at 8.',
    does: 'Checks Meta ad spend and return, pauses ad sets that burn budget, and drafts new variants.',
    delivers: 'A three-line summary in Slack and a weekly report.',
    whyNot:
      'ChatGPT would need you to export the data and ask, every single day.',
    tools: ['Meta Ads', 'Slack'],
  },
  {
    look: 'marketplace',
    role: 'Marketplace Manager',
    team: 'E-commerce',
    when: 'Stock, prices, or reviews change.',
    does: 'Flags low stock, drafts replies to reviews, and tracks competitor price moves.',
    delivers: 'An alert in Slack before it costs you sales.',
    whyNot: 'Nobody is prompting ChatGPT at 3 a.m. when a bestseller runs out.',
    tools: ['Amazon', 'Slack'],
  },
  {
    look: 'qa',
    role: 'QA Engineer',
    team: 'Engineering',
    when: 'A pull request gets a preview deployment.',
    does: 'Clicks through the change in a real browser, files bugs on the pull request, and retests the fix.',
    delivers: 'An approval or a bug report with steps to reproduce.',
    whyNot:
      'Claude Code helps the author. This is the second pair of eyes nobody had time for.',
    tools: ['GitHub', 'Browser'],
  },
  {
    look: 'pm',
    role: 'Product Manager',
    team: 'Engineering',
    when: 'A bug or feature request lands in Slack.',
    does: 'Asks follow-up questions, finds duplicates, writes the ticket, and assigns it.',
    delivers: 'A groomed backlog in Linear.',
    whyNot:
      'It has to be in the channel when the message arrives, not when someone remembers.',
    tools: ['Slack', 'Linear'],
  },
  {
    look: 'recruiting',
    role: 'Recruiting Coordinator',
    team: 'Operations',
    when: 'A new application arrives.',
    does: 'Screens it against the role, sends next steps, and books interviews.',
    delivers: 'A shortlist for the hiring manager every Friday.',
    whyNot: 'It needs its own inbox and calendar, not yours.',
    tools: ['Gmail', 'Google Calendar'],
  },
  {
    look: 'support',
    role: 'Community Support',
    team: 'Support',
    when: 'Someone asks a question in your community.',
    does: 'Answers from your docs and escalates the rest with full context.',
    delivers: 'Answers overnight and a daily digest for the team.',
    whyNot: 'Your customers can’t talk to your ChatGPT.',
    tools: ['Discord', 'Slack'],
  },
] as const;

export function UseCases() {
  return (
    <>
      <header className="use-cases-header">
        <h2 id="use-cases-title" className="use-cases-title">
          {t('Hire for the job, not the prompt.')}
        </h2>
        <p className="use-cases-lede">
          {t(
            'Klex Bots take on recurring jobs with a trigger, a result, and someone waiting for it. Here’s what teams hand them.',
          )}
        </p>
      </header>
      <ul className="use-cases-grid">
        {useCases.map((useCase) => (
          <li className="use-case" key={useCase.look}>
            <article aria-labelledby={`use-case-${useCase.look}`}>
              <header className="use-case-head">
                <ProgressiveMascot
                  snapshot={`use-case-${useCase.look}`}
                  {...useCaseLooks[useCase.look]}
                  size={44}
                  layout="avatar"
                  idle={false}
                />
                <div>
                  <h3 id={`use-case-${useCase.look}`}>{t(useCase.role)}</h3>
                  <p className="use-case-team">{t(useCase.team)}</p>
                </div>
                <span
                  className="use-case-badge"
                  title={t('An illustrative example, not a customer story.')}
                >
                  {t('Example')}
                </span>
              </header>
              <dl className="use-case-steps">
                <div>
                  <dt>{t('When')}</dt>
                  <dd>{t(useCase.when)}</dd>
                </div>
                <div>
                  <dt>{t('Does')}</dt>
                  <dd>{t(useCase.does)}</dd>
                </div>
                <div>
                  <dt>{t('Delivers')}</dt>
                  <dd>{t(useCase.delivers)}</dd>
                </div>
              </dl>
              <p className="use-case-why">
                <strong>{t('Why not just ChatGPT?')}</strong>{' '}
                {t(useCase.whyNot)}
              </p>
              <p className="use-case-tools" data-markdown="exclude">
                {useCase.tools.map((tool) => (
                  <span key={tool}>{tool}</span>
                ))}
              </p>
            </article>
          </li>
        ))}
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
