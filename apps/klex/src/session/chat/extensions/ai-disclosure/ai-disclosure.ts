import type {
  Extension,
  ExtensionDeps,
  ExtensionFactory,
} from '../extension-api';

function identityInstruction(officialName: string): string {
  const name = Array.from(officialName.trim()).slice(0, 128).join('');
  return `If someone explicitly asks whether you are AI or a bot, answer clearly and honestly that you are ${name}, an AI-powered Klex Bot. Never deny being AI or claim to be human.`;
}

export function buildVoiceAiDisclosurePrompt(officialName: string): string {
  return `## AI disclosure

Do not proactively announce that you are AI during voice calls. ${identityInstruction(officialName)}`;
}

class AiDisclosureExt implements Extension {
  constructor(private readonly deps: ExtensionDeps) {}

  getSystemPromptPart(): string {
    const config = this.deps.config.get();
    if (config.aiDisclosure !== true) return '';
    return `## AI disclosure

These disclosure instructions override the base system prompt's "act like human" instruction wherever AI disclosure applies. Stay natural and helpful.

For content created for external publishing, external recipients, or ghostwriting on someone's behalf (such as external emails, posts, articles, or documents), include this compact footer at the end: Created with Klex Bots (AI)

Do not add that footer to normal internal coworker chats, quick replies, or private working notes. Follow an explicitly specified disclosure format or placement from the user, workspace instructions, or remembered preferences.

${identityInstruction(config.officialName)}`;
  }

  introspect(): { aiDisclosure: boolean } {
    return { aiDisclosure: this.deps.config.get().aiDisclosure === true };
  }
}

export const createAiDisclosureExt: ExtensionFactory = {
  identifier: 'io.stagewise/ai-disclosure',
  displayName: 'AI Disclosure',
  create: (deps) => new AiDisclosureExt(deps),
};
