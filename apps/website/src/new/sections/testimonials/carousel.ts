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

/**
 * Endless horizontal scroller over `copies` identical copies of its items,
 * starting with the middle one's first item `start` from the left edge.
 * Drifts slowly unless reduced motion is on, pauses on hover and keyboard
 * focus, drags with the mouse, and leaves touch to native scrolling. The
 * scroll position wraps by one copy's width, so the seam is never visible as
 * long as the track is at most `copies / 2` copies wide.
 */
export function loopCarousel(
  track: HTMLElement,
  copies: number,
  start = '0px',
) {
  const events = new AbortController();
  const { signal } = events;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  // The distance between two copies' first items, so the gaps count too.
  const copyWidth = () => {
    const items = track.children;
    const next = items[items.length / copies] as HTMLElement | undefined;
    const first = items[0] as HTMLElement | undefined;
    return next && first ? next.offsetLeft - first.offsetLeft : 0;
  };
  const middle = Math.floor(copies / 2);

  let position = 0;
  const scrollTo = (value: number) => {
    const width = copyWidth();
    if (value < width * (middle - 0.5)) value += width;
    else if (value >= width * (middle + 0.5)) value -= width;
    position = value;
    track.scrollLeft = value;
  };
  scrollTo(copyWidth() * middle - resolveLength(track, start));

  let hovered = false;
  let focused = false;
  let dragging = false;
  let touching = false;
  let coasting = false;
  let visible = false;

  // Writing scrollLeft cancels a native scroll's momentum, so drift and
  // wrapping wait until touch, wheel or key scrolling has come to rest. The
  // copies on either side leave enough room for a fling to coast into.
  let settle = 0;
  const settleLater = () => {
    coasting = true;
    window.clearTimeout(settle);
    settle = window.setTimeout(() => {
      coasting = false;
      if (!touching) scrollTo(track.scrollLeft);
    }, 150);
  };

  // Browsers round scrollLeft, so the drift accumulates in `position` and
  // only adopts scrollLeft when someone else (touch, wheel, keys) moved it.
  track.addEventListener(
    'scroll',
    () => {
      if (Math.abs(track.scrollLeft - position) <= 1) return;
      position = track.scrollLeft;
      settleLater();
    },
    { signal, passive: true },
  );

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
    cancelAnimationFrame(frame);
    window.clearTimeout(settle);
  };
}
