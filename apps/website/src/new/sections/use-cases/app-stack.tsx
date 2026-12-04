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
const leaveDelay = 150;

const reducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The bot's apps as a fanned stack of windows. Hovering, tapping, or focusing a
 * window behind the front one raises it above the others in its own slot; it
 * never changes position, and it sinks back when the pointer or focus leaves.
 */
export function AppStack({ windows }: { windows: AppWindow[] }) {
  const stack = useRef<HTMLDivElement>(null);
  const [raised, setRaised] = useState<number | null>(null);
  // A window that is sinking back keeps its high z-index until its conceal
  // animation ends, so nothing pops in front of it halfway.
  const [sinking, setSinking] = useState<number | null>(null);
  const raisedRef = useRef<number | null>(null);
  const leave = useRef<number>(undefined);

  const raise = useCallback((index: number | null) => {
    window.clearTimeout(leave.current);
    const current = raisedRef.current;
    if (current === index) return;
    if (current !== null && !reducedMotion()) setSinking(current);
    raisedRef.current = index;
    setRaised(index);
  }, []);

  const scheduleLower = () => {
    window.clearTimeout(leave.current);
    leave.current = window.setTimeout(() => raise(null), leaveDelay);
  };

  useEffect(() => {
    const element = stack.current;
    if (!element) return;
    const events = new AbortController();
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (!element.contains(event.target as Node)) raise(null);
      },
      { signal: events.signal },
    );
    element.addEventListener(
      'focusout',
      (event) => {
        if (!element.contains(event.relatedTarget as Node | null)) raise(null);
      },
      { signal: events.signal },
    );
    return () => {
      events.abort();
      window.clearTimeout(leave.current);
    };
  }, [raise]);

  return (
    <div ref={stack} className="use-case-stack">
      {windows.map((appWindow, index) => {
        const isRaised = raised === index;
        const visible = raised === null ? index === 0 : isRaised;
        return (
          <div
            className="use-case-window"
            key={appWindow.app}
            data-raised={isRaised || undefined}
            data-sinking={(!isRaised && sinking === index) || undefined}
            style={
              {
                '--depth': index,
                '--tilt': `${tilts[index]}deg`,
              } as CSSProperties
            }
            onAnimationEnd={(event) => {
              if (event.animationName === 'use-case-window-conceal')
                setSinking((current) => (current === index ? null : current));
            }}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse') return;
              raise(index === 0 ? null : index);
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse' && isRaised) scheduleLower();
            }}
          >
            <button
              type="button"
              className="use-case-frame-bar"
              aria-pressed={visible}
              // A mouse already raised the window on hover.
              onClick={(event) => {
                if ((event.nativeEvent as PointerEvent).pointerType === 'mouse')
                  return;
                raise(index === 0 || isRaised ? null : index);
              }}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible'))
                  raise(index === 0 ? null : index);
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
              aria-hidden={visible ? undefined : true}
            >
              {appWindow.body}
            </div>
          </div>
        );
      })}
    </div>
  );
}
