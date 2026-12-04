import './guides-faq.css';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@stagewise/ui';
import { IconPlusOutline18 } from '@stagewise/ui/icons/nucleo/ui-outline-18/IconPlusOutline18.tsx';

import { docsUrl, html, t } from '@/i18n';

import { showDeferredSections } from '../../deferred-sections';
import { mountIsland } from '../../island';

export const guidesFaqMarkup = `
  <section class="new-guides-faq" id="guides-faq" aria-label="${showDeferredSections ? html('Guides and FAQs') : html('Frequently Asked Questions')}">
    <div class="new-guides-faq-mount"></div>
  </section>
`;

const guideGroups = [
  {
    title: 'Use cases',
    links: [
      { title: 'Explore Bot Templates', path: '/guides/bot-templates' },
      {
        title: 'Software Engineer template',
        path: '/guides/software-engineer',
      },
    ],
  },
  {
    title: 'Guides',
    links: [
      { title: 'Create a company-handbook', path: '/guides/company-handbook' },
      {
        title: 'Create distinct identities and permissions for every bot',
        path: '/guides/bot-identities',
      },
      {
        title: 'Use shared messaging boards',
        path: '/guides/shared-messaging-boards',
      },
      {
        title: 'Make Klex Bots work together',
        path: '/guides/bot-collaboration',
      },
      { title: 'Use Klex Bots securely', path: '/guides/secure-bot-usage' },
    ],
  },
  {
    title: 'Docs',
    links: [
      { title: 'Quickstart', path: '/bot/quickstart' },
      { title: 'Self-hosting', path: '/cloud/self-hosting' },
      { title: 'Data privacy', path: '/cloud/data-privacy' },
      { title: 'All docs', path: '' },
    ],
  },
] as const;

const questions = [
  {
    question: 'What can Klex Bots do?',
    answer:
      'By connecting the tools your company uses, Klex Bots perform tasks and deliver work in those tools.',
  },
  {
    question: 'Do I still need ChatGPT or Claude?',
    answer:
      'Yes. They’re great for doing your own work faster. Klex Bots take on the recurring jobs you’d otherwise hire someone for.',
  },
  {
    question: 'What’s a good first Klex Bot?',
    answer:
      'A job you’ve explained to a new hire more than once: a daily report, ticket triage, or testing every pull request.',
  },
  {
    question: 'How can I connect the apps my company uses?',
    answer:
      "The Klex Cloud lets you create and connect a new identity for every new Klex Bot per app. That way, a Klex Bot called Jonathan will become @jonathan on your team's Slack.",
  },
  {
    question: 'What can they see?',
    answer:
      'They can only see through connectors, so they will only see what you connect and give permissions to.',
  },
  {
    question: 'Can they handle recurring tasks?',
    answer:
      'Ask them to set up a schedule and they will repeatedly start working on the specified task.',
  },
  {
    question: "Will they work while I'm away?",
    answer:
      "That's the whole point. Klex Bots will work while you sleep, attend a conference or hold a meetup.",
  },
  {
    question: 'Can I use more than one Klex Bot?',
    answer:
      'You should use more than one Klex Bot. Every Bot should get a distinct identity and a narrow job. The Bots will collaborate as a team.',
  },
  {
    question: 'Can I self-host Klex?',
    answer:
      'Yes. Klex is open source. Run it on your own infrastructure and keep all of your Klex Bots’ data with you, or let us host them in the Klex Cloud.',
  },
  {
    question: 'How is my data protected in the Klex Cloud?',
    answer:
      'All Cloud-hosted Bot data, including memory, is encrypted in transit and at rest. Our SOC 2 Type 2 audit and ISO 27001 certification are underway.',
  },
  {
    question: 'How do I get started?',
    answer:
      'Create your first Klex Bot in the Klex Cloud, or follow the quickstart to run it on your own machine.',
  },
] as const;

export function GuidesFaq() {
  return (
    <>
      {showDeferredSections && (
        <nav
          data-markdown="include"
          className="guides-intro"
          id="guides"
          aria-labelledby="guides-title"
        >
          <h2 id="guides-title">
            {t('Best practices for building a Bot-native team.')}
          </h2>
          <div className="guides-groups">
            {guideGroups.map(({ title, links }) => (
              <section key={title} aria-label={t(title)}>
                <h3>{t(title)}</h3>
                <ul className="guides-links">
                  {links.map(({ title: label, path }) => (
                    <li key={path}>
                      <a href={docsUrl(path)}>
                        <span>{t(label)}</span>
                        <span aria-hidden="true">→</span>
                      </a>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </nav>
      )}
      <section className="guides-faq" id="faq" aria-labelledby="faq-title">
        <h2 id="faq-title">{t('Frequently Asked Questions')}</h2>
        <Accordion defaultValue={[questions[0].question]}>
          {questions.map(({ question, answer }) => (
            <AccordionItem
              key={question}
              value={question}
              className="guides-faq-item"
            >
              <AccordionTrigger className="guides-faq-trigger">
                <span>{t(question)}</span>
                <span className="guides-faq-icon" aria-hidden="true">
                  <IconPlusOutline18 size={24} />
                </span>
              </AccordionTrigger>
              <AccordionContent keepMounted className="guides-faq-answer">
                <p>{t(answer)}</p>
              </AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </section>
    </>
  );
}

export const mountGuidesFaq = () => mountIsland('guides-faq', <GuidesFaq />);
