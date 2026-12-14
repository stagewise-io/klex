import { describe, expect, it } from 'vitest';

import { describeVoiceCapabilities } from './capabilities';

const namespace = (name: string, count: number) => ({
  name,
  capabilities: Array.from({ length: count }, (_, index) => ({
    name: `${name}Tool${index}`,
  })),
});

describe('describeVoiceCapabilities', () => {
  it('lists connected namespaces with their tools', () => {
    expect(
      describeVoiceCapabilities({
        namespaces: [namespace('web', 2), namespace('empty', 0)],
      }),
    ).toBe('Connected now: web (webTool0, webTool1); plus JavaScript, memory.');
  });

  it('renders identical tool sets identically regardless of order', () => {
    const forward = describeVoiceCapabilities({
      namespaces: [namespace('web', 2), namespace('cloud', 3)],
    });
    const reversed = describeVoiceCapabilities({
      namespaces: [
        {
          ...namespace('cloud', 3),
          capabilities: namespace('cloud', 3).capabilities.toReversed(),
        },
        namespace('web', 2),
      ],
    });
    expect(reversed).toBe(forward);
    expect(forward.indexOf('cloud')).toBeLessThan(forward.indexOf('web'));
  });

  it('says so when nothing external is connected', () => {
    expect(describeVoiceCapabilities({ namespaces: [] })).toBe(
      'Connected now: no external tools; plus JavaScript, memory.',
    );
  });

  it('collapses the largest namespaces to counts when the list runs long', () => {
    const text = describeVoiceCapabilities({
      namespaces: [namespace('huge', 200), namespace('web', 2)],
    });
    expect(text).toBe(
      'Connected now: huge (200 tools); web (webTool0, webTool1); plus JavaScript, memory.',
    );
  });
});
