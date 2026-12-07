import { useApp } from 'ink';
import { render } from 'ink-testing-library';
import type { ReactElement, ReactNode } from 'react';

type InkApp = ReturnType<typeof useApp>;

export type InkTestView = ReturnType<typeof render> & {
  /**
   * Writes input once Ink has run the effects of every committed frame.
   * Ink registers `useInput` handlers in passive effects, which React's legacy
   * root runs in a later macrotask, so a frame can be visible before the
   * component that drew it receives input.
   */
  press: (input: string) => Promise<void>;
  type: (text: string) => Promise<void>;
  settle: () => Promise<void>;
};

export function renderInk(tree: ReactElement): InkTestView {
  let app: InkApp | undefined;
  function AppProbe({ children }: { children: ReactNode }) {
    app = useApp();
    return children;
  }
  const view = render(<AppProbe>{tree}</AppProbe>);
  const settle = async () => {
    if (!app) throw new Error('Ink app context is not mounted');
    await app.waitUntilRenderFlush();
  };
  const press = async (input: string) => {
    await settle();
    view.stdin.write(input);
  };
  return {
    ...view,
    press,
    type: async (text) => {
      for (const character of text) await press(character);
    },
    settle,
  };
}
