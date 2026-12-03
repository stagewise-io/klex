import './coworkers.css';

import {
  Button,
  Card,
  CardContent,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stagewise/ui';

import { t } from '@/i18n';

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
    topic: 'Trigger',
    sectionTitle: 'Who starts the work',
    assistant: {
      title: 'You prompt it, every time',
      text: 'It waits for your next message.',
    },
    coworker: {
      title: 'Starts on its own',
      text: 'Events, schedules, and teammates set it off, even while you’re away.',
    },
  },
  {
    topic: 'Accounts',
    sectionTitle: 'Identity',
    assistant: {
      title: 'Works as you',
      text: 'Uses your accounts and access.',
    },
    coworker: {
      title: 'Has its own accounts',
      text: 'Shows up as itself in Slack, GitHub, and more.',
    },
  },
  {
    topic: 'Teamwork',
    sectionTitle: 'Collaboration',
    assistant: {
      title: 'One-on-one with you',
      text: 'You pass on context and coordinate the work.',
    },
    coworker: {
      title: 'Works with your whole team',
      text: 'Coordinates and shares context with people and other bots.',
    },
  },
  {
    topic: 'Learning',
    sectionTitle: 'Memory',
    assistant: {
      title: 'Remembers your chats',
      text: 'Memory centered on your preferences and projects.',
    },
    coworker: {
      title: 'Learns your company',
      text: 'People, processes, and decisions, growing with every job.',
    },
  },
] as const;

const guidance = [
  {
    side: 'assistant',
    title: 'Use ChatGPT, Claude, or Claude Code when…',
    items: [
      'You’re doing the work yourself and want it done faster.',
      'You’re drafting, researching, or coding at the keyboard.',
      'It’s a one-off question or a personal task.',
    ],
    examples: [
      'Summarize this contract for me.',
      'Help me fix this failing test.',
    ],
  },
  {
    side: 'coworker',
    title: 'Hire a Klex Bot when…',
    items: [
      'You’d otherwise hire someone for it.',
      'The job comes back every day or week, or something sets it off.',
      'It needs its own accounts and should happen without you.',
      'Several people or tools are involved.',
    ],
    examples: [
      'Every morning, check our ad spend and pause what’s burning budget.',
      'Test every pull request before it’s merged.',
    ],
  },
] as const;

type BotName = 'jonathan' | 'kristine' | 'monica' | 'jeff';
type Kind = 'you' | 'person' | 'company' | 'clock' | 'assistant' | BotName;
type Member = {
  x: number;
  y: number;
  kind: Kind;
  /** The assistant acts through this identity instead of its own. */
  assisted?: boolean;
};
type Scene = {
  members: Member[];
  links?: [number, number][];
  /** One-way handoffs, drawn as a short arrow in the gap between members. */
  arrows?: [number, number][];
};

// Coordinates are in a 160 x 64 stage. Every scene uses the same symbols:
// people, the assistant, and Klex Bots, joined by plain links or one-way arrows.
const scenes: Record<string, { personal: Scene; team: Scene }> = {
  Trigger: {
    personal: {
      members: [
        { x: 54, y: 32, kind: 'you' },
        { x: 106, y: 32, kind: 'assistant' },
      ],
      arrows: [[0, 1]],
    },
    team: {
      members: [
        { x: 34, y: 32, kind: 'clock' },
        { x: 80, y: 32, kind: 'monica' },
        { x: 126, y: 32, kind: 'person' },
      ],
      arrows: [
        [0, 1],
        [2, 1],
      ],
    },
  },
  Accounts: {
    personal: { members: [{ x: 80, y: 32, kind: 'you', assisted: true }] },
    team: {
      members: [
        { x: 26, y: 32, kind: 'you' },
        { x: 62, y: 32, kind: 'jonathan' },
        { x: 98, y: 32, kind: 'monica' },
        { x: 134, y: 32, kind: 'kristine' },
      ],
    },
  },
  Teamwork: {
    personal: {
      members: [
        { x: 54, y: 32, kind: 'you' },
        { x: 106, y: 32, kind: 'assistant' },
      ],
      links: [[0, 1]],
    },
    team: {
      members: [
        // Optically even rather than geometrically equilateral: the round
        // nodes make a true equilateral triangle read as too tall.
        { x: 80, y: 12.5, kind: 'jonathan' },
        { x: 52, y: 52.5, kind: 'you' },
        { x: 108, y: 52.5, kind: 'kristine' },
      ],
      links: [
        [0, 1],
        [1, 2],
        [2, 0],
      ],
    },
  },
};

// Learning is shown as a thought: who is learning, and what it thinks about.
const thoughts: Record<string, { personal: Kind[]; team: Kind[] }> = {
  Learning: {
    personal: ['assistant', 'you'],
    team: ['monica', 'you', 'company', 'jonathan'],
  },
};

function ThoughtArt({ thinker, about }: { thinker: Kind; about: Kind[] }) {
  return (
    <div className="coworkers-thought">
      <span className="coworkers-node">
        <Glyph kind={thinker} />
      </span>
      <span className="coworkers-thought-tail" />
      <span className="coworkers-thought-bubble">
        {about.map((kind) => (
          <span className="coworkers-node" key={kind}>
            <Glyph kind={kind} small />
          </span>
        ))}
      </span>
    </div>
  );
}

function Glyph({ kind, small }: { kind: Kind; small?: boolean }) {
  if (kind === 'assistant' || kind === 'you') {
    return (
      <span className="coworkers-label">
        {kind === 'assistant' ? 'AI' : t('You')}
      </span>
    );
  }
  if (kind === 'company') {
    return (
      <svg
        viewBox="0 0 20 20"
        fill="none"
        className="coworkers-person"
        aria-hidden="true"
      >
        <path d="M5 16V5.5h7V16M12 8.5h3V16M3.5 16h13M7.5 8h2M7.5 10.5h2M7.5 13h2" />
      </svg>
    );
  }
  if (kind === 'clock') {
    return (
      <svg
        viewBox="0 0 20 20"
        fill="none"
        className="coworkers-person"
        aria-hidden="true"
      >
        <circle cx="10" cy="10" r="6" />
        <path d="M10 6.75V10l2.25 1.5" />
      </svg>
    );
  }
  if (kind === 'person') {
    return (
      <svg
        viewBox="0 0 20 20"
        fill="none"
        className="coworkers-person"
        aria-hidden="true"
      >
        <circle cx="10" cy="7.75" r="2.75" />
        <path d="M4.75 16a5.25 5.25 0 0 1 10.5 0" />
      </svg>
    );
  }
  return (
    <ProgressiveMascot
      snapshot={kind}
      {...heroLooks[kind]}
      size={small ? 15 : 20}
      layout="avatar"
      idle={false}
    />
  );
}

function MiniDiagram({ topic, team }: { topic: string; team: boolean }) {
  const thought = thoughts[topic]?.[team ? 'team' : 'personal'];
  if (thought) {
    const [thinker, ...about] = thought;
    return (
      <div
        className="coworkers-art"
        data-side={team ? 'team' : 'personal'}
        aria-hidden="true"
      >
        <ThoughtArt thinker={thinker} about={about} />
      </div>
    );
  }
  const {
    members,
    links = [],
    arrows = [],
  } = scenes[topic][team ? 'team' : 'personal'];
  return (
    <div
      className="coworkers-art"
      data-side={team ? 'team' : 'personal'}
      aria-hidden="true"
    >
      <div className="coworkers-stage">
        <svg viewBox="0 0 160 64" fill="none" aria-hidden="true">
          {links.map(([from, to]) => (
            <line
              key={`${from}-${to}`}
              vectorEffect="non-scaling-stroke"
              x1={members[from].x}
              y1={members[from].y}
              x2={members[to].x}
              y2={members[to].y}
            />
          ))}
          {arrows.map(([from, to]) => {
            const direction = Math.sign(members[to].x - members[from].x);
            const start = members[from].x + 19 * direction;
            const end = members[to].x - 19 * direction;
            const tip = end - 4 * direction;
            const y = members[from].y;
            return (
              <path
                key={`${from}-${to}`}
                className="coworkers-arrow"
                vectorEffect="non-scaling-stroke"
                d={`M${start} ${y}H${end}M${tip} ${y - 4}L${end} ${y}L${tip} ${y + 4}`}
              />
            );
          })}
        </svg>
        {members.map(({ x, y, kind, assisted }) => (
          <span
            className="coworkers-node coworkers-member"
            data-kind={kind}
            style={{ left: `${(x / 160) * 100}%`, top: `${(y / 64) * 100}%` }}
            key={`${x}-${y}`}
          >
            <Glyph kind={kind} />
            {assisted && (
              <span className="coworkers-badge">
                <Glyph kind="assistant" />
              </span>
            )}
          </span>
        ))}
      </div>
    </div>
  );
}

export function Coworkers() {
  return (
    <>
      <h2 id="coworkers-title" className="coworkers-title">
        <span>{t('ChatGPT, Claude, and Claude Code make you faster.')}</span>{' '}
        <span>{t('Klex Bots add a teammate.')}</span>
      </h2>
      <div className="coworkers-guidance">
        <p className="coworkers-guidance-lede">
          {t('Most teams need both. Here’s how to tell which one a job needs.')}
        </p>
        <div className="coworkers-guidance-columns">
          {guidance.map(({ side, title, items, examples }) => (
            <section
              key={side}
              className="coworkers-guidance-column"
              data-side={side}
              aria-label={t(title)}
            >
              <h4>{t(title)}</h4>
              <ul>
                {items.map((item) => (
                  <li key={item}>{t(item)}</li>
                ))}
              </ul>
              <p className="coworkers-guidance-examples-title">
                {side === 'assistant'
                  ? t('Sounds like a prompt:')
                  : t('Sounds like a job description:')}
              </p>
              <ul className="coworkers-guidance-examples">
                {examples.map((example) => (
                  <li key={example}>“{t(example)}”</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <p className="coworkers-guidance-test">
          {t(
            'Quick test: would you write a prompt for it, or a job description?',
          )}
        </p>
      </div>
      <h3 className="coworkers-why-title">{t('Why the difference matters')}</h3>
      <Card className="coworkers-card ring-0">
        <CardContent className="px-0">
          <Table className="coworkers-comparison">
            <TableCaption className="sr-only">
              {t('ChatGPT, Claude, and Claude Code compared with Klex Bots')}
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">
                  <div className="coworkers-product" aria-hidden="true">
                    <span className="coworkers-assistant-symbol">AI</span>
                  </div>
                  <span
                    data-markdown="include"
                    className="coworkers-column-title"
                    data-font="plain"
                  >
                    ChatGPT, Claude &amp; Claude Code
                  </span>
                  <p data-markdown="exclude">
                    {t('Built to make you faster.')}
                  </p>
                </TableHead>
                <TableHead scope="col">
                  <div className="coworkers-product" aria-hidden="true">
                    {(['monica', 'jonathan', 'kristine'] as const).map(
                      (bot) => (
                        <ProgressiveMascot
                          key={bot}
                          snapshot={bot}
                          {...heroLooks[bot]}
                          size={64}
                          layout="avatar"
                          idle={false}
                        />
                      ),
                    )}
                  </div>
                  <span className="coworkers-column-title">Klex Bots</span>
                  <p data-markdown="exclude">{t('Built to do the job.')}</p>
                  <Button
                    size="lg"
                    data-markdown="exclude"
                    className="coworkers-cta rounded-full px-4"
                    nativeButton={false}
                    role="link"
                    render={<a href="https://cloud.klex.bot" />}
                  >
                    {t('Create a Klex Bot')}
                  </Button>
                </TableHead>
              </TableRow>
            </TableHeader>
            {comparisons.map(({ topic, sectionTitle, assistant, coworker }) => (
              <TableBody
                key={topic}
                aria-labelledby={`coworkers-${topic.toLowerCase()}-title`}
              >
                <TableRow className="coworkers-topic-row">
                  <TableHead colSpan={2} scope="rowgroup">
                    <h3
                      id={`coworkers-${topic.toLowerCase()}-title`}
                      className="coworkers-topic-title"
                    >
                      {t(sectionTitle)}
                    </h3>
                  </TableHead>
                </TableRow>
                <TableRow>
                  {[assistant, coworker].map(({ title, text }, index) => (
                    <TableCell key={title}>
                      <MiniDiagram topic={topic} team={index === 1} />
                      <strong className="coworkers-cell-title">
                        {t(title)}
                      </strong>
                      <p>{t(text)}</p>
                    </TableCell>
                  ))}
                </TableRow>
              </TableBody>
            ))}
          </Table>
        </CardContent>
      </Card>
    </>
  );
}

export const mountCoworkers = () => mountIsland('coworkers', <Coworkers />);
