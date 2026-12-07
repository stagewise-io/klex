import { Text, useInput } from 'ink';
import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { renderInk } from './test-support';

function LoadedPicker({ onEnter }: { onEnter: () => void }) {
  useInput((_input, key) => {
    if (key.return) onEnter();
  });
  return <Text>Ready</Text>;
}

function Screen({ onEnter }: { onEnter: () => void }) {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    void Promise.resolve().then(() => setLoaded(true));
  }, []);
  return loaded ? <LoadedPicker onEnter={onEnter} /> : <Text>Loading</Text>;
}

describe('renderInk', () => {
  it('delivers input pressed as soon as a frame mounts a new handler', async () => {
    const onEnter = vi.fn();
    const view = renderInk(<Screen onEnter={onEnter} />);
    const pressed = new Promise<void>((resolve) => {
      const writeFrame = view.stdout.write;
      view.stdout.write = (frame: string) => {
        writeFrame(frame);
        if (frame.includes('Ready'))
          queueMicrotask(() => void view.press('\r').then(resolve));
      };
    });
    await pressed;
    expect(onEnter).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
