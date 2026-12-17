import { expect, it } from 'vitest';

import type { ExtensionDeps } from '../extension-api';
import {
  buildVoiceAiDisclosurePrompt,
  createAiDisclosureExt,
} from './ai-disclosure';

it('is disabled by default and follows config and name changes without restart', () => {
  const config: { aiDisclosure?: boolean; officialName: string } = {
    officialName: 'Echo',
  };
  const ext = createAiDisclosureExt.create({
    config: { get: () => config },
  } as unknown as ExtensionDeps);
  expect(ext.getSystemPromptPart?.()).toBe('');
  expect(ext.introspect?.()).toEqual({ aiDisclosure: false });
  config.aiDisclosure = true;
  const prompt = ext.getSystemPromptPart?.();
  expect(prompt).toContain('## AI disclosure');
  expect(prompt).toContain('override the base system prompt');
  expect(prompt).toContain('Created with Klex Bots (AI)');
  expect(prompt).toContain(
    'external publishing, external recipients, or ghostwriting',
  );
  expect(prompt).toContain(
    'Do not add that footer to normal internal coworker chats, quick replies, or private working notes',
  );
  expect(prompt).toContain(
    'user, workspace instructions, or remembered preferences',
  );
  expect(prompt).toContain('Echo, an AI-powered Klex Bot');
  expect(prompt).toContain('Never deny being AI or claim to be human');
  expect(ext.introspect?.()).toEqual({ aiDisclosure: true });
  config.officialName = '  Nova  ';
  expect(ext.getSystemPromptPart?.()).toContain('Nova, an AI-powered Klex Bot');
  config.aiDisclosure = false;
  expect(ext.getSystemPromptPart?.()).toBe('');
  expect(ext.introspect?.()).toEqual({ aiDisclosure: false });
});

it('trims and truncates names by Unicode code point for chat and voice', () => {
  const officialName = `  ${'🌟'.repeat(140)}  `;
  const ext = createAiDisclosureExt.create({
    config: { get: () => ({ aiDisclosure: true, officialName }) },
  } as unknown as ExtensionDeps);
  for (const prompt of [
    ext.getSystemPromptPart?.(),
    buildVoiceAiDisclosurePrompt(officialName),
  ]) {
    expect(prompt).toContain(`${'🌟'.repeat(128)}, an AI-powered Klex Bot`);
    expect(prompt).not.toContain('🌟'.repeat(129));
  }
});

it('keeps voice disclosure reactive and honest without publication footers', () => {
  const prompt = buildVoiceAiDisclosurePrompt('  Echo  ');
  expect(prompt).toContain('## AI disclosure');
  expect(prompt).toContain(
    'Do not proactively announce that you are AI during voice calls',
  );
  expect(prompt).toContain('Echo, an AI-powered Klex Bot');
  expect(prompt).toContain('Never deny being AI or claim to be human');
  expect(prompt).not.toContain('Created with');
  expect(createAiDisclosureExt.identifier).toBe('io.stagewise/ai-disclosure');
  expect(createAiDisclosureExt.displayName).toBe('AI Disclosure');
});
