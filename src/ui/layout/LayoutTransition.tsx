/**
 * Switching layouts eases in (DSK-37): the panels a layout brings fade and
 * slide in from their side over 200 ms, so the app seems to open out or close
 * in around you rather than snap. Panels that stay where they were don't move,
 * and the canvas never fades. With reduced motion (the system setting, or a
 * low-power device) the switch is instant.
 *
 * Nothing in the panels knows about it: the moment the layout setting changes,
 * before React draws the new layout, this notes what's in the layout row; once
 * the new layout is on screen, it eases in what's new.
 */

import { useEffect, useLayoutEffect, useRef } from 'react';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { getAdaptiveBudget } from '../../platform/adaptiveBudget';

/** How long a panel takes to ease in. Longer feels sluggish. */
export const LAYOUT_TRANSITION_MS = 200;

/** How far a panel slides in from its side, in pixels. */
export const LAYOUT_SLIDE_PX = 12;

/** The layout row a switch rearranges. */
const ROW_SELECTOR = '.app-main';

/** What never eases in: the canvas stays put while panels come and go around it. */
const STILL_SELECTOR = '.canvas-area-wrapper';

/** The row's items: its children, looking through `display: contents` wrappers. */
export function layoutItems(row: Element): Element[] {
  return Array.from(row.children).flatMap((child) =>
    getComputedStyle(child).display === 'contents' ? layoutItems(child) : [child],
  );
}

/**
 * Ease in the items that weren't in the row before the switch, each from the
 * side of the row it's on. Returns those it eased in.
 */
export function easeInNew(items: readonly Element[], before: ReadonlySet<Element>, row: DOMRect): Element[] {
  const eased: Element[] = [];
  for (const item of items) {
    if (before.has(item) || typeof item.animate !== 'function') continue;
    if (item.matches(STILL_SELECTOR) || item.querySelector(STILL_SELECTOR)) continue;
    const box = item.getBoundingClientRect();
    const fromLeft = box.left + box.width / 2 < row.left + row.width / 2;
    const offset = fromLeft ? -LAYOUT_SLIDE_PX : LAYOUT_SLIDE_PX;
    item.animate(
      [
        { opacity: 0, transform: `translateX(${offset}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: LAYOUT_TRANSITION_MS, easing: 'ease-out' },
    );
    eased.push(item);
  }
  return eased;
}

/** Mounted once in the editor: eases in what a layout switch brings. */
export function LayoutTransition() {
  const mode = useUIPreferencesStore((s) => s.layout.defaultMode);
  const before = useRef<Set<Element> | null>(null);

  // The store calls this as the setting changes, before React redraws: the
  // row still shows the old layout.
  useEffect(
    () =>
      useUIPreferencesStore.subscribe((next, previous) => {
        if (next.layout.defaultMode === previous.layout.defaultMode) return;
        const row = document.querySelector(ROW_SELECTOR);
        before.current = row ? new Set(layoutItems(row)) : null;
      }),
    [],
  );

  // The new layout is in the DOM and not yet painted.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was || getAdaptiveBudget().reduceMotion) return;
    const row = document.querySelector(ROW_SELECTOR);
    if (row) easeInNew(layoutItems(row), was, row.getBoundingClientRect());
  }, [mode]);

  return null;
}
