import { expect, it } from 'vitest';

import type { ExtensionDeps } from '../extension-api';
import { createNameLoaderExt } from './name-loader';

it('keeps the prompt and introspection in sync when the configured name changes', () => {
  const config = { officialName: '  Echo  ' };
  const ext = createNameLoaderExt.create({
    config: { get: () => config },
  } as unknown as ExtensionDeps);

  expect(ext.getSystemPromptPart?.()).toContain('Echo');
  expect(ext.introspect?.()).toEqual({ name: 'Echo' });

  // Preserve replacement characters literally and truncate by Unicode code point.
  const name = '$&' + '🦊'.repeat(126);
  config.officialName = '  ' + name + 'extra';
  expect(ext.getSystemPromptPart?.().split('\n')).toContain(name);
  expect(ext.introspect?.()).toEqual({ name });
});
