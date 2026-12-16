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
function copyWidth(list: HTMLElement, itemsPerCopy: number) {
  const next = list.children[itemsPerCopy] as HTMLElement | undefined;
  const first = list.children[0] as HTMLElement | undefined;
  return next && first ? next.offsetLeft - first.offsetLeft : 0;
}

/**
 * How many copies give a fling room to coast at least `runway` track widths
 * either way before the loop has to wrap.
 */
export function copiesNeeded(
  track: HTMLElement,
  list: HTMLElement,
  itemsPerCopy: number,
  runway = 3,
) {
  const width = copyWidth(list, itemsPerCopy);
  if (!width) return 0;
  // The visible track and the early-wrap margin at the far end take up two
  // more track widths on each side, and the drift one more copy.
  const side = Math.max(
    2,
    Math.ceil((track.clientWidth * (runway + 2)) / width) + 1,
  );
  return side * 2 + 1;
}

/**
 * Endless horizontal scroller `track` over identical copies of
 * `itemsPerCopy` items in `list`, starting with the middle copy's first item
 * `start` from the left edge. Drifts slowly unless reduced motion is on,
 * pauses on hover and keyboard focus, drags with the mouse, and leaves touch,
 * wheel and keys to native scrolling. Once scrolling settles, the position
 * wraps by whole copies back into the middle one, so the seam is never
 * visible. The copy count may change while it runs.
 *
 * The drift translates the list by one copy at a time on the compositor, so
 * it costs no main-thread frames, layout or repaints.
 */
export function loopCarousel(
  track: HTMLElement,
  list: HTMLElement,
  itemsPerCopy: number,
  start = '0px',
) {
  const events = new AbortController();
  const { signal } = events;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  let width = 0;
  let position = 0;
  const scrollTo = (value: number) => {
    if (width) {
      const copies = list.children.length / itemsPerCopy;
      const center = width * Math.floor(copies / 2);
      const offset = (value - center + width / 2) % width;
      value = center + ((offset + width) % width) - width / 2;
    }
    track.scrollLeft = value;
    position = track.scrollLeft;
  };

  const drift = list.animate(null, { iterations: Number.POSITIVE_INFINITY });
  drift.pause();
  const measure = () => {
    const next = copyWidth(list, itemsPerCopy);
    if (!next || next === width) return;
    const progress = width
      ? ((drift.currentTime as number | null) ?? 0) / (width / speed) / 1000
      : 0;
    width = next;
    const duration = (width / speed) * 1000;
    (drift.effect as KeyframeEffect).setKeyframes([
      { transform: 'translateX(0)' },
      { transform: `translateX(${-width}px)` },
    ]);
    // Whole-pixel steps keep the text crisp and repaint 24 times a second.
    drift.effect?.updateTiming({ duration, easing: `steps(${width})` });
    drift.currentTime = (progress % 1) * duration;
  };
  measure();
  scrollTo(
    width * Math.floor(list.children.length / itemsPerCopy / 2) -
      resolveLength(track, start),
  );

  let hovered = false;
  let focused = false;
  let dragging = false;
  let touching = false;
  let coasting = false;
  let visible = false;
  const update = () => {
    const paused =
      hovered ||
      focused ||
      dragging ||
      touching ||
      coasting ||
      !visible ||
      reducedMotion.matches ||
      !width;
    if (paused) drift.pause();
    else drift.play();
  };
  reducedMotion.addEventListener('change', update, { signal });

  // Writing scrollLeft cancels a native scroll's momentum, so wrapping waits
  // until touch, wheel or key scrolling has come to rest. scrollend is the
  // signal; the timeout covers browsers without it.
  let settle = 0;
  const settleNow = () => {
    window.clearTimeout(settle);
    coasting = false;
    if (!touching) scrollTo(track.scrollLeft);
    update();
  };
  const settleLater = () => {
    coasting = true;
    update();
    window.clearTimeout(settle);
    settle = window.setTimeout(settleNow, 150);
  };

  track.addEventListener(
    'scroll',
    () => {
      // Our own wraps and drags aren't someone else's scroll to wait for.
      if (Math.abs(track.scrollLeft - position) <= 1) return;
      position = track.scrollLeft;
      // The copies leave several track widths to coast into; only a scroll
      // that still reaches the last one wraps early, momentum or not. The
      // drift shows up to one more copy past the right edge.
      const edge = track.clientWidth;
      if (position < edge || position > track.scrollWidth - edge * 2 - width)
        scrollTo(position);
      settleLater();
    },
    { signal, passive: true },
  );
  track.addEventListener('scrollend', () => coasting && settleNow(), {
    signal,
  });

  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  });
  observer.observe(track);

  // Keep the carousel the same width when the copies' content resizes, e.g.
  // after the logos load.
  const resize = new ResizeObserver(() => {
    measure();
    scrollTo(track.scrollLeft);
    update();
  });
  resize.observe(list);
  // Added copies move the middle one; follow it unless a scroll is coasting.
  const added = new MutationObserver(() => {
    measure();
    if (!coasting && !touching && !dragging) scrollTo(track.scrollLeft);
    update();
  });
  added.observe(list, { childList: true });

  track.addEventListener(
    'pointerenter',
    (event) => {
      if (event.pointerType === 'mouse') hovered = true;
      update();
    },
    { signal },
  );
  track.addEventListener(
    'pointerleave',
    (event) => {
      if (event.pointerType === 'mouse') hovered = false;
      update();
    },
    { signal },
  );
  // Mouse clicks also focus the track; only keyboard focus should hold it.
  track.addEventListener(
    'focusin',
    () => {
      focused = track.matches(':focus-visible');
      update();
    },
    { signal },
  );
  track.addEventListener(
    'focusout',
    () => {
      focused = false;
      update();
    },
    { signal },
  );
  track.addEventListener(
    'touchstart',
    () => {
      touching = true;
      update();
    },
    { signal, passive: true },
  );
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
      startScroll = track.scrollLeft;
      update();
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
      startScroll = track.scrollLeft + distance;
    },
    { signal },
  );
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    delete track.dataset.dragging;
    update();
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
    drift.cancel();
    window.clearTimeout(settle);
  };
}
