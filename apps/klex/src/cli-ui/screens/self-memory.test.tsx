import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { expect, it, onTestFinished, vi } from 'vitest';

import type { AdminApiClient } from '../api-client';
import { ScreenMetaProvider, useScreenMeta } from '../hooks/use-screen-meta';
import { SelfMemoryScreen } from './self-memory';

function Footer() {
  const { meta } = useScreenMeta();
  return (
    <Text>
      {meta.keys.map(({ key, label }) => key + ' ' + label).join(' | ')}
    </Text>
  );
}
function renderScreen(
  getSelfMemory: AdminApiClient['getSelfMemory'],
  width = 80,
) {
  const onBack = vi.fn();
  const apiClient = { getSelfMemory } as AdminApiClient;
  const view = render(
    <ScreenMetaProvider>
      <Footer />
      <SelfMemoryScreen apiClient={apiClient} onBack={onBack} />
    </ScreenMetaProvider>,
  );
  onTestFinished(() => view.unmount());
  Object.defineProperty(view.stdout, 'columns', {
    value: width,
    configurable: true,
  });
  view.stdout.emit('resize');
  return { ...view, onBack };
}
it('offers only read-only actions and can retry a failed read', async () => {
  const view = renderScreen(
    vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue('## Job\n- Support releases'),
  );
  await vi.waitFor(() =>
    expect(view.lastFrame()).toContain('Failed to load Self memory'),
  );
  expect(view.lastFrame()).toContain('↑↓ Scroll | r Refresh | esc Back');
  view.stdin.write('r');
  await vi.waitFor(() =>
    expect(view.lastFrame()).toContain('Support releases'),
  );
  view.stdin.write('\u001b');
  await vi.waitFor(() => expect(view.onBack).toHaveBeenCalledOnce());
});
it.each([40, 80, 120])(
  'wraps and scrolls all Self memory rows at %i columns',
  async (width) => {
    const selfMemory = `HEAD-${'x'.repeat(1200)}-TAIL`;
    const view = renderScreen(async () => selfMemory, width);
    // Wait for Ink to measure wrapped rows before dispatching scroll keys.
    await vi.waitFor(() =>
      expect(view.lastFrame()).toMatch(/of [1-9]\d* lines/),
    );
    expect(view.lastFrame()).toContain('HEAD');
    expect(view.lastFrame()).not.toContain('TAIL');
    for (let index = 0; index < 50; index++) view.stdin.write('\u001b[B');
    await vi.waitFor(() => expect(view.lastFrame()).toContain('TAIL'));
    expect(view.lastFrame()).not.toContain('HEAD');
    expect(
      (view.lastFrame() ?? '')
        .split('\n')
        .every((line) => line.length <= width),
    ).toBe(true);
    expect((view.lastFrame() ?? '').split('\n').length).toBeLessThanOrEqual(24);
  },
);
