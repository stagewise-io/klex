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

/**
 * The bot's apps as a fanned stack of windows. Selecting a window behind the
 * front one swipes the windows in front of it to the left, leaving a thumb of
 * each at the edge, so it shows in full without moving.
 *
 * A narrow rail over the thumbs and the start of the title bars picks windows
 * by height alone: each window owns one fixed band in it whatever is selected,
 * so moving the pointer up and down steps through the windows and back.
 */
export function AppStack({ windows }: { windows: AppWindow[] }) {
  const stack = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(0);
  const last = windows.length - 1;

  useEffect(() => {
    const element = stack.current;
    if (!element) return;
    const events = new AbortController();
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!element.contains(event.target as Node)) setSelected(0);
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
        if (next && !element.contains(next) && !next.contains(element))
          setSelected(0);
      },
      { signal: events.signal },
    );
    return () => events.abort();
  }, []);

  return (
    <div
      ref={stack}
      className="use-case-stack"
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') setSelected(0);
      }}
    >
      {windows.map((appWindow, index) => (
        <div
          className="use-case-window"
          key={appWindow.app}
          data-swiped={index < selected || undefined}
          style={
            {
              '--depth': index,
              '--tilt': `${tilts[index]}deg`,
            } as CSSProperties
          }
        >
          <button
            type="button"
            className="use-case-frame-bar"
            aria-pressed={index === selected}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') setSelected(index);
            }}
            onClick={() => setSelected(index)}
            onFocus={(event) => {
              if (event.currentTarget.matches(':focus-visible'))
                setSelected(index);
            }}
          >
            <span className="use-case-frame-icon">
              {apps[appWindow.app].icon}
            </span>
            {apps[appWindow.app].name}
            <span className="use-case-frame-place">{appWindow.place}</span>
            <span className="use-case-frame-thumb" aria-hidden="true">
              {apps[appWindow.app].icon}
            </span>
          </button>
          <div
            className="use-case-frame-body"
            aria-hidden={index === selected ? undefined : true}
          >
            {appWindow.body}
          </div>
        </div>
      ))}
      {windows.map((appWindow, index) => (
        <span
          key={appWindow.app}
          className="use-case-scrub"
          aria-hidden="true"
          data-first={index === 0 || undefined}
          data-last={index === last || undefined}
          style={{ '--band': index } as CSSProperties}
          onPointerEnter={() => setSelected(index)}
          onPointerMove={() => setSelected(index)}
          onPointerDown={() => setSelected(index)}
        />
      ))}
    </div>
  );
}
