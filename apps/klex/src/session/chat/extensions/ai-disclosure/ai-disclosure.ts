import type {
  Extension,
  ExtensionDeps,
  ExtensionFactory,
} from '../extension-api';
import { formatOfficialName } from '../name-loader';
import identity from './identity-prompt-part.md';
import chat from './system-prompt-part.md';
import voice from './voice-system-prompt-part.md';

function identityInstruction(officialName: string): string {
  return identity
    .trimEnd()
    .replace('{{name}}', () => formatOfficialName(officialName));
}

export function buildVoiceAiDisclosurePrompt(officialName: string): string {
  return [voice.trimEnd(), identityInstruction(officialName)].join(' ');
}

class AiDisclosureExt implements Extension {
  constructor(private readonly deps: ExtensionDeps) {}

  getSystemPromptPart(): string {
    const config = this.deps.config.get();
    if (config.aiDisclosure !== true) return '';
    return [chat.trimEnd(), identityInstruction(config.officialName)].join(
      '\n\n',
    );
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
