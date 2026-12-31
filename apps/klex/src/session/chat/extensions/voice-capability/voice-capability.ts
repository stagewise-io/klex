import type { Extension, ExtensionFactory } from '../extension-api';
import systemPromptPart from './system-prompt-part.md';

export interface VoiceCapabilityExtConfig {
  /**
   * Whether a voice conversation model resolves right now. Read once per
   * step, so adding or removing a voice model applies to the next step.
   * Throwing counts as no voice model: a selected but misconfigured model
   * fails the call path the same way.
   */
  hasVoiceModel: () => boolean;
}

class VoiceCapabilityExt implements Extension {
  constructor(private readonly config: VoiceCapabilityExtConfig) {}

  getSystemPromptPart(): string {
    return this.hasVoiceModel() ? '' : systemPromptPart;
  }

  introspect(): Record<string, unknown> {
    return { hasVoiceModel: this.hasVoiceModel() };
  }

  private hasVoiceModel(): boolean {
    try {
      return this.config.hasVoiceModel();
    } catch {
      return false;
    }
  }
}

/**
 * Tells the bot when it cannot take voice calls, so it explains the missing
 * voice model instead of promising a call that its runtime would reject.
 */
export function createVoiceCapabilityExt(
  config: VoiceCapabilityExtConfig,
): ExtensionFactory {
  return {
    identifier: 'io.stagewise/voice-capability',
    displayName: 'Voice Capability',
    create: () => new VoiceCapabilityExt(config),
  };
}
