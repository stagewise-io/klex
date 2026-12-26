import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdminApiClient } from '../api-client';
import { ScreenMetaProvider, useScreenMeta } from '../hooks/use-screen-meta';
import { TextInputActiveProvider } from '../hooks/use-text-input-active';
import { ToastContext } from '../hooks/use-toast';
import { SelfMemoryScreen } from './self-memory';

function makeClient(overrides: Partial<AdminApiClient> = {}) {
  return {
    getSelfMemory: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as unknown as AdminApiClient;
}

function Footer() {
  const { meta } = useScreenMeta();
  return (
    <Text>
      {meta.keys.map(({ key, label }) => key + ' ' + label).join(' | ')}
    </Text>
  );
}
const views: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.unmount();
});
function renderScreen(apiClient = makeClient(), width = 80) {
  const onBack = vi.fn();
  const pushToast = vi.fn();
  const view = render(
    <ScreenMetaProvider>
      <TextInputActiveProvider>
        <ToastContext.Provider
          value={{ toasts: [], pushToast, dismissToast: vi.fn() }}
        >
          <Footer />
          <SelfMemoryScreen apiClient={apiClient} onBack={onBack} />
        </ToastContext.Provider>
      </TextInputActiveProvider>
    </ScreenMetaProvider>,
  );
  Object.defineProperty(view.stdout, 'columns', {
    value: width,
    configurable: true,
  });
  view.stdout.emit('resize');
  views.push(view);
  return { ...view, onBack, pushToast };
}
describe('SelfMemoryScreen', () => {
  it('shows Self without generation actions and navigates back', async () => {
    const view = renderScreen(
      makeClient({
        getSelfMemory: vi
          .fn()
          .mockResolvedValue('## Job\n\n- Support releases'),
      }),
    );
    await vi.waitFor(() =>
      expect(view.lastFrame()).toContain('Support releases'),
    );
    expect(view.lastFrame()).toContain('↑↓ Scroll | r Refresh | esc Back');
    view.stdin.write('\u001b');
    await vi.waitFor(() => expect(view.onBack).toHaveBeenCalledOnce());
  });
  it('offers only read-only actions after a failed read and retries', async () => {
    const client = makeClient({
      getSelfMemory: vi
        .fn()
        .mockRejectedValueOnce(new Error('Offline'))
        .mockResolvedValue(null),
    });
    const view = renderScreen(client);
    await vi.waitFor(() =>
      expect(view.lastFrame()).toContain('Failed to load Self memory'),
    );
    expect(view.lastFrame()).toContain('↑↓ Scroll | r Refresh | esc Back');
    view.stdin.write('r');
    await vi.waitFor(() =>
      expect(view.lastFrame()).toContain('No Self memory yet'),
    );
    expect(client.getSelfMemory).toHaveBeenCalledTimes(2);
  });

  it.each([40, 80, 120])(
    'wraps and scrolls all Self memory rows at %i columns',
    async (width) => {
      const selfMemory = `HEAD-${'x'.repeat(1200)}-TAIL`;
      const view = renderScreen(
        makeClient({ getSelfMemory: vi.fn().mockResolvedValue(selfMemory) }),
        width,
      );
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
      expect((view.lastFrame() ?? '').split('\n').length).toBeLessThanOrEqual(
        24,
      );
    },
  );
});
