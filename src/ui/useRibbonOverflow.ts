/**
 * The ribbon's overflow (DSK-200). In a narrow panel, such as Split, the tab's
 * groups wrap onto rows hidden under the first, and a "…" button drops those
 * rows down over the page. The first row never moves, and nothing remounts:
 * the hidden rows are the same controls, clipped.
 *
 * A click on "…" opens the rows until a second click, Escape, or a press
 * elsewhere in the app; a press inside a menu or dialog one of the controls
 * opened (they render outside the app root) leaves them open. Passing over "…"
 * does nothing, so reaching for Find beside it never drops the rows over the
 * page. Tabbing onto a hidden control opens them while focus stays in the ribbon.
 *
 * The groups that folded carry `data-folded` (and `data-row-start` where a
 * folded row begins), so the open panel can draw separators between groups, and
 * `hiddenActive` says whether a folded control applies to the selection, so "…"
 * can show that the ribbon is hiding the state of your text.
 *
 * Groups with a `data-fold-priority` (Home's, DSK-255) fold by priority, not
 * position: the lowest folds first wherever it sits. Others (Insert and the
 * contextual tabs) fold from the end, as the rows wrap.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type RefObject,
} from 'react';


/** The ribbon's clusters, which wrap as whole units. */
const GROUP_SELECTOR = '.document-editor-toolbar-group';

/** A control showing that it applies to the selection, such as an active list button. */
const ACTIVE_SELECTOR = '.document-editor-toolbar-btn.active';
/** An active control in a group that folded out of the first row. */
const HIDDEN_ACTIVE_SELECTOR = `${GROUP_SELECTOR}[data-folded] ${ACTIVE_SELECTOR}`;

type OpenMode = 'focus' | 'pinned';

/** A group's fold priority (DSK-255): the lowest folds first. */
const FOLD_PRIORITY_ATTR = 'data-fold-priority';

/**
 * The bottom of the first row: the topmost laid-out groups' (a hidden tab's
 * have no size). Topmost rather than first: a group folded by priority moves
 * after the others, so the first in the document may not be on the first row.
 */
function firstRowBottom(strip: HTMLElement): number | null {
  const boxes: DOMRect[] = [];
  for (const group of strip.querySelectorAll<HTMLElement>(GROUP_SELECTOR)) {
    const box = group.getBoundingClientRect();
    if (box.height > 0) boxes.push(box);
  }
  if (boxes.length === 0) return null;
  const top = Math.min(...boxes.map((box) => box.top));
  return Math.max(...boxes.filter((box) => box.top < top + 1).map((box) => box.bottom));
}

/**
 * Which groups to fold (DSK-255): the lowest priority first, and of equal
 * priorities the later, until `fits` says the rest fit on the first row.
 */
export function chooseFolded<T>(
  groups: readonly T[],
  priorityOf: (group: T) => number,
  fits: (folded: ReadonlySet<T>) => boolean,
): Set<T> {
  const folded = new Set<T>();
  if (fits(folded)) return folded;
  const byFoldOrder = groups
    .map((group, index) => ({ group, index, priority: priorityOf(group) }))
    .sort((a, b) => a.priority - b.priority || b.index - a.index);
  for (const { group } of byFoldOrder) {
    folded.add(group);
    if (fits(folded)) break;
  }
  return folded;
}

/**
 * Fold the groups that carry a priority by priority (DSK-255): a folded group
 * moves after the others with CSS `order`, so nothing remounts, and folded
 * groups keep their order among themselves. Run before the groups are marked.
 */
export function applyFoldPriority(strip: HTMLElement): void {
  const groups = Array.from(strip.querySelectorAll<HTMLElement>(`${GROUP_SELECTOR}[${FOLD_PRIORITY_ATTR}]`)).filter(
    (group) => group.getBoundingClientRect().height > 0,
  );
  for (const group of groups) group.style.order = '';
  if (groups.length === 0) return;
  const folded = chooseFolded(
    groups,
    (group) => Number(group.getAttribute(FOLD_PRIORITY_ATTR)),
    (candidate) => {
      for (const group of groups) group.style.order = candidate.has(group) ? '1' : '';
      const bottom = firstRowBottom(strip);
      return groups.every((group) => candidate.has(group) || bottom === null || group.getBoundingClientRect().top < bottom - 1);
    },
  );
  // A folded group that still found room on the first row goes back to its own
  // place there: the row holds the same groups, so the same width, in the
  // person's order. Only groups that wrapped stay moved.
  const bottom = firstRowBottom(strip);
  const roomFound = [...folded].filter((group) => bottom !== null && group.getBoundingClientRect().top < bottom - 1);
  for (const group of roomFound) group.style.order = '';
}

/** Whether `element` sits on a row below the strip's first. */
export function isBelowFirstRow(element: Element, strip: HTMLElement): boolean {
  const bottom = firstRowBottom(strip);
  return bottom !== null && element.getBoundingClientRect().top >= bottom - 1;
}

/** Whether any of the strip's groups wrapped below its first row. */
export function wrapsPastFirstRow(strip: HTMLElement): boolean {
  const bottom = firstRowBottom(strip);
  if (bottom === null) return false;
  for (const group of strip.querySelectorAll<HTMLElement>(GROUP_SELECTOR)) {
    const box = group.getBoundingClientRect();
    if (box.height > 0 && box.top >= bottom - 1) return true;
  }
  return false;
}

/**
 * Mark the groups that wrapped below the first row (`data-folded`) and those that
 * begin a folded row (`data-row-start`). Returns whether any group folded.
 */
export function markFoldedGroups(strip: HTMLElement): boolean {
  const bottom = firstRowBottom(strip);
  const left = strip.getBoundingClientRect().left;
  let overflowing = false;
  for (const group of strip.querySelectorAll<HTMLElement>(GROUP_SELECTOR)) {
    const box = group.getBoundingClientRect();
    const folded = bottom !== null && box.height > 0 && box.top >= bottom - 1;
    group.toggleAttribute('data-folded', folded);
    group.toggleAttribute('data-row-start', folded && box.left - left < 2);
    overflowing ||= folded;
  }
  return overflowing;
}

/** Whether a folded group holds a control that applies to the selection. */
export function hiddenActiveIn(strip: HTMLElement): boolean {
  return strip.querySelector(HIDDEN_ACTIVE_SELECTOR) !== null;
}

/**
 * @param stripRef The element holding the tab panels, clipped to one row.
 * @param toolbarRef The whole ribbon: presses inside it never close the rows.
 * @param tabKey The active tab: a new tab is measured afresh and starts closed.
 * @param enabled False where the ribbon shows every row in the flow (the
 *   phone's Format panel, DSK-275): nothing folds, so nothing is measured.
 */
export function useRibbonOverflow(
  stripRef: RefObject<HTMLElement>,
  toolbarRef: RefObject<HTMLElement>,
  tabKey: unknown,
  enabled = true,
) {
  const [overflowing, setOverflowing] = useState(false);
  const [hiddenActive, setHiddenActive] = useState(false);
  const [mode, setMode] = useState<OpenMode | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const open = overflowing && mode !== null;

  // Measure on any size change: the panel's width, and each tab panel's own
  // height, which changes when its groups wrap differently.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || !enabled) {
      setOverflowing(false);
      return undefined;
    }
    const measure = () => {
      applyFoldPriority(strip);
      setOverflowing(markFoldedGroups(strip));
      setHiddenActive(hiddenActiveIn(strip));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    for (const panel of Array.from(strip.children)) observer.observe(panel);
    return () => observer.disconnect();
  }, [stripRef, tabKey, enabled]);

  // Which controls are active changes with the selection, not the size: re-read
  // it after each render of the ribbon. Classes only, no layout, so it costs
  // nothing while typing.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip) setHiddenActive(hiddenActiveIn(strip));
  });

  useEffect(() => {
    setMode(null);
  }, [tabKey]);

  // While open, Escape and presses elsewhere in the app close the rows.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Focus on a control that is about to be clipped moves to "…".
      if (stripRef.current?.contains(document.activeElement)) moreRef.current?.focus();
      setMode(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (toolbarRef.current?.contains(target)) return;
      if (!document.getElementById('root')?.contains(target)) return;
      setMode(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, stripRef, toolbarRef]);

  // Opened by keyboard focus: closed again when focus leaves the ribbon.
  useEffect(() => {
    const toolbar = toolbarRef.current;
    if (mode !== 'focus' || !toolbar) return undefined;
    const onFocusOut = (event: globalThis.FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (!(next && toolbar.contains(next))) setMode(null);
    };
    toolbar.addEventListener('focusout', onFocusOut);
    return () => toolbar.removeEventListener('focusout', onFocusOut);
  }, [mode, toolbarRef]);

  const toggle = useCallback(() => setMode((current) => (current === 'pinned' ? null : 'pinned')), []);

  const moreProps = {
    ref: moreRef,
    'aria-expanded': open,
    'data-active-hidden': (overflowing && hiddenActive) || undefined,
    onClick: toggle,
  };

  const stripProps = {
    onFocus: (event: FocusEvent) => {
      const strip = stripRef.current;
      if (mode === null && strip && overflowing && isBelowFirstRow(event.target, strip)) setMode('focus');
    },
  };

  return { overflowing, open, hiddenActive: overflowing && hiddenActive, moreProps, stripProps };
}
