import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { type App, apps } from './mockups';

export type AppWindow = { app: App; place: string; body: ReactNode };

/** Clockwise only: it lifts each window's left edge, where its app name sits. */
const tilts = [0, 1, 2.5, 4.5];
/** How long the pointer must rest on a window before it opens the fan. */
const hoverIntent = 280;
const closeDelay = 120;

/**
 * The bot's apps as a fanned stack of windows. Hovering, tapping, or focusing a
 * window behind the front one swipes the windows in front of it away to the
 * left, so it shows in full without moving. Swiped windows take no pointer
 * events, so they can't steal hover while the fan is open. A mouse opens it
 * only after resting on a window, so sweeping across the stack does nothing.
 */
export function AppStack({ windows }: { windows: AppWindow[] }) {
  const stack = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(0);
  const closing = useRef<number>(undefined);
  const opening = useRef<number>(undefined);

  const show = useCallback((index: number) => {
    window.clearTimeout(closing.current);
    window.clearTimeout(opening.current);
    setOpen(index);
  }, []);

  const scheduleClose = () => {
    window.clearTimeout(closing.current);
    closing.current = window.setTimeout(() => setOpen(0), closeDelay);
  };

  useEffect(() => {
    const element = stack.current;
    if (!element) return;
    const events = new AbortController();
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!element.contains(event.target as Node)) show(0);
      },
      { signal: events.signal },
    );
    element.addEventListener(
      'focusout',
      // A tap inside moves focus to nothing or to the focusable carousel
      // around the stack; pointerdown above handles taps, so only close when
      // keyboard focus moves somewhere else.
      (event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !element.contains(next) && !next.contains(element)) show(0);
      },
      { signal: events.signal },
    );
    return () => {
      events.abort();
      window.clearTimeout(closing.current);
      window.clearTimeout(opening.current);
    };
  }, [show]);

  return (
    <div ref={stack} className="use-case-stack">
      {windows.map((appWindow, index) => (
        <div
          className="use-case-window"
          key={appWindow.app}
          data-swiped={index < open || undefined}
          style={
            {
              '--depth': index,
              '--away': open - index,
              '--tilt': `${tilts[index]}deg`,
            } as CSSProperties
          }
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse') return;
            window.clearTimeout(closing.current);
            window.clearTimeout(opening.current);
            if (index === open) return;
            opening.current = window.setTimeout(() => show(index), hoverIntent);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== 'mouse') return;
            window.clearTimeout(opening.current);
            if (open !== 0) scheduleClose();
          }}
        >
          <button
            type="button"
            className="use-case-frame-bar"
            aria-pressed={index === open}
            // A mouse already opened the fan on hover.
            onClick={(event) => {
              if ((event.nativeEvent as PointerEvent).pointerType === 'mouse')
                return;
              show(index === open ? 0 : index);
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
            aria-hidden={index === open ? undefined : true}
          >
            {appWindow.body}
          </div>
        </div>
      ))}
    </div>
  );
}
