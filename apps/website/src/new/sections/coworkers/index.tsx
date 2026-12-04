import './coworkers.css';

import { docsUrl, t } from '@/i18n';

import { heroLooks } from '../../bot-looks';
import { mountIsland } from '../../island';
import { ProgressiveMascot } from '../../static-mascot';

export const coworkersMarkup = `
  <section class="new-coworkers" id="coworkers" aria-labelledby="coworkers-title">
    <div class="new-coworkers-mount"></div>
  </section>
`;

const comparisons = [
  {
    topic: 'Who starts the work',
    assistant: ['You prompt it, every time', 'It waits for your next message.'],
    coworker: [
      'Starts on its own',
      'Events, schedules, and teammates set it off, even while you’re away.',
    ],
  },
  {
    topic: 'Identity',
    assistant: ['Works as you', 'Uses your accounts and access.'],
    coworker: [
      'Has its own accounts',
      'Shows up as itself in Slack, GitHub, and more.',
    ],
  },
  {
    topic: 'Collaboration',
    assistant: [
      'One-on-one with you',
      'You pass on context and coordinate the work.',
    ],
    coworker: [
      'Works with your whole team',
      'Coordinates and shares context with people and other bots.',
    ],
  },
  {
    topic: 'Memory',
    assistant: [
      'Remembers your chats',
      'Memory centered on your preferences and projects.',
    ],
    coworker: [
      'Learns your company',
      'People, processes, and decisions, growing with every job.',
    ],
  },
  {
    topic: 'Best for',
    assistant: [
      'Your own work, faster',
      'Drafting, research, and coding at the keyboard.',
    ],
    coworker: [
      'Jobs you’d hire someone for',
      'Recurring work across several people and tools.',
    ],
  },
] as const;

const examples = {
  assistant: 'Summarize this contract for me.',
  coworker:
    'Every morning, check our ad spend and pause what’s burning budget.',
} as const;

// Illustrative, not a customer's data: the four kinds of memory from the docs.
const memories = [
  {
    kind: 'Person',
    text: 'Kristine signs off on every offer above the salary band.',
    source: 'Learned in #hiring',
  },
  {
    kind: 'Decision',
    text: 'Take-home tasks are capped at two hours.',
    source: 'Agreed with Jonathan',
  },
  {
    kind: 'Project',
    text: 'Backend role: three final rounds booked, offer due Friday.',
    source: 'From the hiring board',
  },
  {
    kind: 'Skill',
    text: 'Reply to every candidate within 24 hours, from Monica’s own email.',
    source: 'Learned from feedback',
  },
] as const;

function MemorySnippet() {
  return (
    <aside
      className="coworkers-memory"
      aria-labelledby="coworkers-memory-title"
    >
      <header className="coworkers-memory-header">
        <ProgressiveMascot
          snapshot="monica"
          {...heroLooks.monica}
          size={36}
          layout="avatar"
          idle={false}
        />
        <div>
          <h3 id="coworkers-memory-title">{t('Monica’s memory')}</h3>
          <p>{t('Recruiting bot, a few weeks into the job')}</p>
        </div>
      </header>
      <ul className="coworkers-memory-list">
        {memories.map(({ kind, text, source }) => (
          <li key={kind}>
            <span className="coworkers-memory-kind">{t(kind)}</span>
            <p>{t(text)}</p>
            <span className="coworkers-memory-source">{t(source)}</span>
          </li>
        ))}
      </ul>
      <p className="coworkers-memory-note">
        {t('Illustrative example.')}{' '}
        <a href={docsUrl('/bot/concepts/memory')}>
          {t('How memory works')} <span aria-hidden="true">→</span>
        </a>
      </p>
    </aside>
  );
}

export function Coworkers() {
  return (
    <>
      <header className="coworkers-intro">
        <h2 id="coworkers-title" className="coworkers-title">
          <span>{t('ChatGPT, Claude, and Claude Code make you faster.')}</span>{' '}
          <span>{t('Klex Bots add a teammate.')}</span>
        </h2>
        <p>
          {t(
            'Quick test: would you write a prompt for it, or a job description?',
          )}
        </p>
      </header>
      <div className="coworkers-layout">
        <table className="coworkers-comparison">
          <caption className="sr-only">
            {t('ChatGPT, Claude, and Claude Code compared with Klex Bots')}
          </caption>
          <thead>
            <tr>
              <td />
              <th scope="col" data-side="assistant">
                <span className="coworkers-product" aria-hidden="true">
                  <span className="coworkers-assistant-symbol">AI</span>
                </span>
                <span data-markdown="include">
                  ChatGPT, Claude &amp; Claude Code
                </span>
              </th>
              <th scope="col" data-side="coworker">
                <span className="coworkers-product" aria-hidden="true">
                  {(['monica', 'jonathan', 'kristine'] as const).map((bot) => (
                    <ProgressiveMascot
                      key={bot}
                      snapshot={bot}
                      {...heroLooks[bot]}
                      size={28}
                      layout="avatar"
                      idle={false}
                    />
                  ))}
                </span>
                <span>Klex Bots</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {comparisons.map(({ topic, assistant, coworker }) => (
              <tr key={topic}>
                <th scope="row">{t(topic)}</th>
                {[assistant, coworker].map(([title, text], index) => (
                  <td key={title} data-side={index ? 'coworker' : 'assistant'}>
                    <strong>{t(title)}</strong>
                    <span>{t(text)}</span>
                  </td>
                ))}
              </tr>
            ))}
            <tr className="coworkers-examples">
              <th scope="row">{t('Sounds like')}</th>
              <td data-side="assistant">
                <q>{t(examples.assistant)}</q>
              </td>
              <td data-side="coworker">
                <q>{t(examples.coworker)}</q>
              </td>
            </tr>
          </tbody>
        </table>
        <MemorySnippet />
      </div>
    </>
  );
}

export const mountCoworkers = () => mountIsland('coworkers', <Coworkers />);
