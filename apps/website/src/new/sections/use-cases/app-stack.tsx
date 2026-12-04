import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import { type App, apps } from './mockups';

export type AppWindow = { app: App; place: string; body: ReactNode };

/** Clockwise only: it lifts each window's left edge, where its app name sits. */
const tilts = [0, 1, 2.5, 4.5];
const resetDelay = 900;

/**
 * The bot's apps as a fanned stack of windows. The first window is in front by
 * default; hovering, tapping, or focusing another brings it forward, and the
 * previous front window takes its place in the fan.
 */
export function AppStack({ windows }: { windows: AppWindow[] }) {
  const stack = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  // The fan slot that last brought a window forward. The window swapped into
  // that slot ends up under the pointer and must not swap straight back.
  const lockedDepth = useRef<number | null>(null);
  const reset = useRef<number>(undefined);

  const show = (index: number) => {
    window.clearTimeout(reset.current);
    setActive(index);
  };

  useEffect(() => {
    const card = stack.current?.closest('article');
    if (!card) return;
    const events = new AbortController();
    const scheduleReset = () => {
      lockedDepth.current = null;
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setActive(0), resetDelay);
    };
    card.addEventListener(
      'pointerleave',
      (event) => event.pointerType === 'mouse' && scheduleReset(),
      { signal: events.signal },
    );
    card.addEventListener(
      'pointerenter',
      () => window.clearTimeout(reset.current),
      { signal: events.signal },
    );
    card.addEventListener(
      'focusout',
      (event) => {
        if (!card.contains(event.relatedTarget as Node | null)) scheduleReset();
      },
      { signal: events.signal },
    );
    return () => {
      events.abort();
      window.clearTimeout(reset.current);
    };
  }, []);

  const depthOf = (index: number) =>
    index === active ? 0 : index === 0 ? active : index;

  return (
    <div ref={stack} className="use-case-stack">
      {windows.map((appWindow, index) => {
        const depth = depthOf(index);
        return (
          <div
            className="use-case-window"
            key={appWindow.app}
            style={
              {
                '--depth': depth,
                '--tilt': `${tilts[depth]}deg`,
              } as CSSProperties
            }
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse') return;
              if (lockedDepth.current === depth) return;
              lockedDepth.current = depth;
              if (depth) show(index);
            }}
          >
            <button
              type="button"
              className="use-case-frame-bar"
              aria-pressed={depth === 0}
              // A mouse already swapped windows on hover; its click lands on the
              // window that moved into that slot and must not swap it back.
              onClick={(event) => {
                if ((event.nativeEvent as PointerEvent).pointerType !== 'mouse')
                  show(index);
              }}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible')) show(index);
              }}
            >
              <span className="use-case-frame-icon">
                {apps[appWindow.app].icon}
              </span>
              {apps[appWindow.app].name}
              <span className="use-case-frame-place">{appWindow.place}</span>
            </button>
            <div
              className="use-case-frame-body"
              aria-hidden={depth === 0 ? undefined : true}
            >
              {appWindow.body}
            </div>
          </div>
        );
      })}
    </div>
  );
}
