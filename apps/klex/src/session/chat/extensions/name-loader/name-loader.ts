import type {
  Extension,
  ExtensionDeps,
  ExtensionFactory,
} from '../extension-api';
import systemPromptPart from './system-prompt-part.md';

/**
 * Maximum allowed length for the official name, in characters.
 * The name is truncated to this length after trimming, regardless
 * of what the config contains.
 */
const MAX_NAME_LENGTH = 128;

export function formatOfficialName(raw: string): string {
  return Array.from(raw.trim()).slice(0, MAX_NAME_LENGTH).join('');
}

export function namePrompt(raw: string): string {
  return systemPromptPart
    .trimEnd()
    .replace('{{name}}', () => formatOfficialName(raw));
}

class NameLoaderExt implements Extension {
  constructor(private readonly deps: ExtensionDeps) {}

  getSystemPromptPart(): string {
    return namePrompt(this.deps.config.get().officialName);
  }

  introspect(): Record<string, unknown> {
    return { name: formatOfficialName(this.deps.config.get().officialName) };
  }
}

/** Loads the configured agent name into a session's system prompt. */
export const createNameLoaderExt: ExtensionFactory = {
  identifier: 'io.stagewise/name-loader',
  displayName: 'Name Loader',
  create: (deps) => new NameLoaderExt(deps),
};
