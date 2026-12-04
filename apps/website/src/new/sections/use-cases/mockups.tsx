import type { ReactNode } from 'react';

import { IconGithub } from '@stagewise/ui/icons/nucleo/social-media/IconGithub.tsx';
import { IconSlack } from '@stagewise/ui/icons/provider/IconSlack.tsx';

import { t } from '@/i18n';

import { useCaseLooks } from '../../bot-looks';
import { ProgressiveMascot } from '../../static-mascot';

export type Look = keyof typeof useCaseLooks;

const logo = (src: string) => <img src={`/connectors/${src}.svg`} alt="" />;

export const apps = {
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

export type App = keyof typeof apps;

export function Post({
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

export function Email({
  to,
  subject,
  children,
}: {
  to: string;
  subject: string;
  children: ReactNode;
}) {
  return (
    <div className="use-case-email">
      <p className="use-case-email-head">
        <span>{t('To')}</span> {to}
      </p>
      <p className="use-case-email-subject">{subject}</p>
      {children}
    </div>
  );
}

/** Rows of a small table; a row's `flag` marks the cell the bot acted on. */
export function Table({
  head,
  rows,
}: {
  head: string[];
  rows: { cells: string[]; flag?: boolean }[];
}) {
  return (
    <table className="use-case-table">
      <thead>
        <tr>
          {head.map((cell) => (
            <th key={cell}>{cell}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.cells[0]} data-flag={row.flag || undefined}>
            {row.cells.map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional columns.
              <td key={index}>{cell}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="use-case-note">{children}</p>;
}
