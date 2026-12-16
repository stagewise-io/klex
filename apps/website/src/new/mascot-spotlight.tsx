import { Klex, observeVisibility } from '@klex/mascot';
import {
  type ComponentProps,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from 'react';

/** How long each mascot in view moves before the next one's turn. */
export const SPOTLIGHT_TURN_MS = 4000;

const members: string[] = [];
const claims: string[] = [];
const listeners = new Set<() => void>();
let turn: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function schedule(restart = false) {
  if (restart && timer) {
    clearInterval(timer);
    timer = null;
  }
  const rotating = members.length > 1 && !claims.length;
  if (rotating && !timer) {
    timer = setInterval(() => {
      const index = turn ? members.indexOf(turn) : -1;
      turn = members[(index + 1) % members.length] ?? null;
      notify();
    }, SPOTLIGHT_TURN_MS);
  } else if (!rotating && timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Takes turns with the other mascots in view until the returned leave. */
export function joinSpotlight(member: string) {
  members.push(member);
  turn ??= member;
  schedule();
  notify();
  return () => {
    const index = members.indexOf(member);
    if (index !== -1) members.splice(index, 1);
    const handover = turn === member;
    if (handover)
      turn = members.length ? (members[index % members.length] ?? null) : null;
    // The next mascot gets a full turn, not what was left of this one's.
    schedule(handover);
    notify();
  };
}

/** Holds the spotlight, e.g. while hovered, until the returned release. */
export function claimSpotlight(member: string) {
  claims.push(member);
  schedule();
  notify();
  return () => {
    const index = claims.indexOf(member);
    if (index !== -1) claims.splice(index, 1);
    if (!claims.length && members.includes(member)) turn = member;
    schedule(true);
    notify();
  };
}

/** The latest claim wins; otherwise the mascots in view take turns. */
export function spotlightLit(member: string) {
  return (claims.at(-1) ?? turn) === member;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * At most one live mascot on the page moves at a time; the others hold a
 * pose that still shows their activity, so the page costs about one
 * animation. Mascots join while `host` is in view and `eligible`, and take
 * turns every few seconds; `claimed`, e.g. the hero's featured bot, takes the
 * spotlight at once while it is a member. Travel and emotes move regardless.
 * Returns whether this mascot may move.
 */
export function useSpotlight(
  host: RefObject<Element | null>,
  claimed = false,
  eligible = true,
) {
  const member = useId();
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (element) return observeVisibility(element, setInView);
  }, [host]);
  const joined = inView && eligible;
  useEffect(() => {
    if (joined) return joinSpotlight(member);
  }, [joined, member]);
  useEffect(() => {
    if (claimed && joined) return claimSpotlight(member);
  }, [claimed, joined, member]);
  return useSyncExternalStore(
    subscribe,
    useCallback(() => spotlightLit(member), [member]),
    () => false,
  );
}

/** A live mascot that holds its pose unless it has the spotlight. */
export function SpotlitKlex({
  host,
  claimed,
  eligible,
  ...props
}: ComponentProps<typeof Klex> & {
  /** The element whose visibility decides whether it takes turns. */
  host: RefObject<Element | null>;
  claimed?: boolean;
  /** False while the mascot is hidden even though `host` is in view. */
  eligible?: boolean;
}) {
  const lit = useSpotlight(host, claimed, eligible);
  return <Klex {...props} hold={props.hold || !lit} />;
}
