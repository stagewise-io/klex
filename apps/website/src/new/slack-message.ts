import './slack-message.css';

import artwork from 'virtual:klex-static-mascots';

import { type BotLook, heroLooks, staticMascotLooks } from './bot-looks';

// Static, authored website content only. body contains trusted message markup.
export function slackMessageMarkup({
  name,
  bot,
  look: avatarLook,
  time,
  body,
  className = '',
  hidden = false,
}: {
  name: string;
  bot?: 'monica' | 'kristine' | 'jonathan' | 'jeff';
  look?: BotLook;
  time: string;
  body: string;
  className?: string;
  hidden?: boolean;
}) {
  const look = avatarLook ?? (bot ? heroLooks[bot] : undefined);
  const avatar =
    look &&
    Object.entries(staticMascotLooks).find(
      ([, candidate]) =>
        candidate.color === look.color &&
        candidate.shape.id === look.shape.id &&
        candidate.material === look.material,
    )?.[0];
  if (look && !avatar) throw new Error(`No static mascot for ${name}`);
  return `<article class="new-slack-message ${className}" ${hidden ? 'hidden' : ''} ${bot ? '' : 'aria-live="off"'}>
    <span class="new-slack-avatar ${look ? 'new-slack-bot-avatar' : 'new-slack-you-avatar'}" aria-hidden="true" ${look ? `style="--slack-avatar-color: ${look.color}"` : ''}>
      ${avatar ? `<img src="${artwork[avatar].src}" alt="" width="32" height="32" />` : name[0]}
    </span>
    <div>
      <p class="new-slack-message-meta"><strong>${name}</strong>${bot ? '<span class="new-slack-bot-label">APP</span>' : ''}<time>${time}</time></p>
      <p>${body}</p>
    </div>
  </article>`;
}
