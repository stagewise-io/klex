const speed = 24; // px per second
const dragThreshold = 6;

/** Resolves a CSS length, e.g. one using `%`, against the track's width. */
function resolveLength(track: HTMLElement, length: string) {
  const probe = document.createElement('div');
  probe.style.paddingLeft = length;
  track.after(probe);
  const value = Number.parseFloat(getComputedStyle(probe).paddingLeft) || 0;
  probe.remove();
  return value;
}

/** The distance between two copies' first items, so the gaps count too. */
function copyWidth(track: HTMLElement, itemsPerCopy: number) {
  const next = track.children[itemsPerCopy] as HTMLElement | undefined;
  const first = track.children[0] as HTMLElement | undefined;
  return next && first ? next.offsetLeft - first.offsetLeft : 0;
}

/**
 * How many copies give a fling room to coast at least `runway` track widths
 * either way before the loop has to wrap.
 */
export function copiesNeeded(
  track: HTMLElement,
  itemsPerCopy: number,
  runway = 3,
) {
  const width = copyWidth(track, itemsPerCopy);
  if (!width) return 0;
  // The visible track and the early-wrap margin at the far end take up two
  // more track widths on each side.
  const side = Math.max(
    2,
    Math.ceil((track.clientWidth * (runway + 2)) / width),
  );
  return side * 2 + 1;
}

/**
 * Endless horizontal scroller over identical copies of `itemsPerCopy` items,
 * starting with the middle copy's first item `start` from the left edge.
 * Drifts slowly unless reduced motion is on, pauses on hover and keyboard
 * focus, drags with the mouse, and leaves touch, wheel and keys to native
 * scrolling. Once scrolling settles, the position wraps by whole copies back
 * into the middle one, so the seam is never visible. The copy count may
 * change while it runs.
 */
export function loopCarousel(
  track: HTMLElement,
  itemsPerCopy: number,
  start = '0px',
) {
  const events = new AbortController();
  const { signal } = events;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  let position = 0;
  const scrollTo = (value: number) => {
    const width = copyWidth(track, itemsPerCopy);
    if (width) {
      const copies = track.children.length / itemsPerCopy;
      const center = width * Math.floor(copies / 2);
      const offset = (value - center + width / 2) % width;
      value = center + ((offset + width) % width) - width / 2;
    }
    position = value;
    track.scrollLeft = value;
  };
  scrollTo(
    copyWidth(track, itemsPerCopy) *
      Math.floor(track.children.length / itemsPerCopy / 2) -
      resolveLength(track, start),
  );

  let hovered = false;
  let focused = false;
  let dragging = false;
  let touching = false;
  let coasting = false;
  let visible = false;

  // Writing scrollLeft cancels a native scroll's momentum, so drift and
  // wrapping wait until touch, wheel or key scrolling has come to rest.
  // scrollend is the signal; the timeout covers browsers without it.
  let settle = 0;
  const settleNow = () => {
    window.clearTimeout(settle);
    coasting = false;
    if (!touching) scrollTo(track.scrollLeft);
  };
  const settleLater = () => {
    coasting = true;
    window.clearTimeout(settle);
    settle = window.setTimeout(settleNow, 150);
  };

  // Browsers round scrollLeft, so the drift accumulates in `position` and
  // only adopts scrollLeft when someone else (touch, wheel, keys) moved it.
  track.addEventListener(
    'scroll',
    () => {
      if (Math.abs(track.scrollLeft - position) <= 1) return;
      position = track.scrollLeft;
      // The copies leave several track widths to coast into; only a scroll
      // that still reaches the last one wraps early, momentum or not.
      const edge = track.clientWidth;
      if (position < edge || position > track.scrollWidth - edge * 2)
        scrollTo(position);
      settleLater();
    },
    { signal, passive: true },
  );
  track.addEventListener('scrollend', () => coasting && settleNow(), {
    signal,
  });

  let frame = 0;
  let last = 0;
  const tick = (now: number) => {
    const paused =
      hovered ||
      focused ||
      dragging ||
      touching ||
      coasting ||
      !visible ||
      reducedMotion.matches;
    if (!paused && last) scrollTo(position + ((now - last) / 1000) * speed);
    last = now;
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);

  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
  });
  observer.observe(track);

  // Keep the carousel the same width when the copies' content resizes, e.g.
  // after the logos load.
  const resize = new ResizeObserver(() => scrollTo(position));
  resize.observe(track);
  // Added copies move the middle one; follow it unless a scroll is coasting.
  const added = new MutationObserver(() => {
    if (!coasting && !touching && !dragging) scrollTo(position);
  });
  added.observe(track, { childList: true });

  track.addEventListener(
    'pointerenter',
    (event) => {
      if (event.pointerType === 'mouse') hovered = true;
    },
    { signal },
  );
  track.addEventListener(
    'pointerleave',
    (event) => {
      if (event.pointerType === 'mouse') hovered = false;
    },
    { signal },
  );
  // Mouse clicks also focus the track; only keyboard focus should hold it.
  track.addEventListener(
    'focusin',
    () => (focused = track.matches(':focus-visible')),
    { signal },
  );
  track.addEventListener('focusout', () => (focused = false), { signal });
  track.addEventListener('touchstart', () => (touching = true), {
    signal,
    passive: true,
  });
  const endTouch = () => {
    touching = false;
    settleLater();
  };
  track.addEventListener('touchend', endTouch, { signal, passive: true });
  track.addEventListener('touchcancel', endTouch, { signal, passive: true });

  let startX = 0;
  let startScroll = 0;
  let moved = false;
  track.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      dragging = true;
      moved = false;
      startX = event.clientX;
      startScroll = position;
    },
    { signal },
  );
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!dragging) return;
      const distance = event.clientX - startX;
      if (!moved && Math.abs(distance) < dragThreshold) return;
      if (!moved) {
        moved = true;
        track.setPointerCapture(event.pointerId);
        track.dataset.dragging = '';
      }
      scrollTo(startScroll - distance);
      startScroll = position + distance;
    },
    { signal },
  );
  const endDrag = () => {
    dragging = false;
    delete track.dataset.dragging;
  };
  window.addEventListener('pointerup', endDrag, { signal });
  window.addEventListener('pointercancel', endDrag, { signal });
  // A drag ends in a click on whatever is under the pointer; swallow that one.
  track.addEventListener(
    'click',
    (event) => {
      if (!moved) return;
      moved = false;
      event.preventDefault();
      event.stopPropagation();
    },
    { signal, capture: true },
  );
  track.addEventListener('dragstart', (event) => event.preventDefault(), {
    signal,
  });

  return () => {
    events.abort();
    observer.disconnect();
    resize.disconnect();
    added.disconnect();
    cancelAnimationFrame(frame);
    window.clearTimeout(settle);
  };
}
