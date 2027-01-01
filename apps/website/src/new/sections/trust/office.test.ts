// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { createSiteContent } from '../../../../../../scripts/agent-site/content.mjs';
import { officeMarkup } from './office';
import { officeMembers } from './office-members';

describe('office Bot descriptions', () => {
  it('includes each profile once in Markdown without adding visible duplicate content', () => {
    const container = document.createElement('div');
    container.innerHTML = officeMarkup;
    const list = container.querySelector('ul[data-markdown="include"]');
    const bots = officeMembers.filter((member) => member.kind === 'bot');
    expect(list?.hasAttribute('hidden')).toBe(true);
    expect(list?.querySelectorAll('li')).toHaveLength(bots.length);
    const markdown = createSiteContent().markdown(
      `<main>${officeMarkup}</main>`,
      'https://www.klex.bot/',
    );
    for (const bot of bots) {
      expect(markdown.split(bot.work)).toHaveLength(2);
      expect(markdown).toContain(`**${bot.name}** · ${bot.role}: ${bot.work}`);
    }
  });
});
