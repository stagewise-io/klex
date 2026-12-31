import { describe, expect, it } from 'vitest';

import type { ExtensionDeps } from '../extension-api';
import { createVoiceCapabilityExt } from './voice-capability';

const deps = {} as ExtensionDeps;

describe('VoiceCapabilityExt — getSystemPromptPart', () => {
  it('treats a voice model that fails to resolve as missing', () => {
    const ext = createVoiceCapabilityExt({
      hasVoiceModel: () => {
        throw new Error('Realtime OpenAI provider requires an API key');
      },
    }).create(deps);
    expect(ext.getSystemPromptPart?.()).toMatch(/\S/);
    expect(ext.introspect?.()).toEqual({ hasVoiceModel: false });
  });

  it('follows a voice model added during the session', () => {
    let hasVoiceModel = false;
    const ext = createVoiceCapabilityExt({
      hasVoiceModel: () => hasVoiceModel,
    }).create(deps);
    expect(ext.getSystemPromptPart?.()).toMatch(/\S/);
    hasVoiceModel = true;
    expect(ext.getSystemPromptPart?.()).toBe('');
  });
});
