/**
 * PageTabStrip — the scroll shell for the row of page tabs (`PageStrip`,
 * DSK-263). It owns the behaviour every tab row needs:
 *
 * - The native horizontal scrollbar is hidden, so it never cuts across a tab;
 *   All pages (in `trailing`) lists whatever has scrolled away.
 * - The open page's tab is kept scrolled into view, also when the row changes
 *   width.
 * - The row is one tab stop (DSK-260): arrow keys, Home and End move between
 *   tabs and group chips, and Enter or Space opens the tab focused.
 *
 * The consumer renders each tab through `renderTab`; a tab's root carries
 * `data-tab-key={item.id}` so the strip can find it. Item ids are tab keys,
 * `kind:id`, because a writing page and a diagram can share a page id.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { Icon } from '../icons';
import { useActiveDocReadOnly } from '../../store/documentRegistry';
import { useBreakpoint } from '../layout/useBreakpoint';
import './PageTabStrip.css';

export interface PageTabStripItem {
  /** The tab's key: `kind:id`. */
  id: string;
  /** Display name, used where the page is listed (All pages). */
  label: string;
  /** Optional colour dot (writing pages). */
  color?: string;
  /** Optional kind icon (writing page or diagram). */
  icon?: ReactNode;
  /** The other pages of this page's group (DSK-262). The consumer's
   *  `renderTab` draws the group; All pages lists them indented under it, and
   *  the row's tab stop counts the group as one item. */
  children?: PageTabStripItem[];
}

interface PageTabStripProps {
  items: PageTabStripItem[];
  /** The tab of the current page: the row's tab stop, kept in view. */
  activeId: string | null;
  /** Open the page of a tab chosen by key. */
  onSelect: (id: string) => void;
  /**
   * Render one tab. The returned element MUST carry `data-tab-key={item.id}`
   * so the strip can keep the current tab in view and move focus between
   * tabs, and must take `tab.tabIndex`: the row is one tab stop (DSK-260).
   */
  renderTab: (item: PageTabStripItem, index: number, tab: PageTabProps) => ReactNode;
  /** Add-page handler; renders the "+" button when provided. The button's
   *  rect is passed so the consumer can anchor its add menu to it. */
  onAdd?: (anchorRect?: DOMRect) => void;
  /** Mute the add button (e.g. a shared doc is offline). Still clickable so the
   *  handler can surface a reason. */
  addDisabled?: boolean;
  /** Tooltip / aria-label for the add button. */
  addTitle?: string;
  /** Text beside the add button's "+" ("Page"), saying what it adds (DSK-260). */
  addLabel?: string;
  /** The add button's menu is open. */
  addExpanded?: boolean;
  /** Content pinned flush-right (All pages, the sidebar button). */
  trailing?: ReactNode;
  /** Outer class (the consumer's bg/border/padding lives here). */
  className?: string;
  ariaLabel?: string;
  /** Two tabs can be lit at once, when the text and the canvas both show. */
  multiselectable?: boolean;
}

/** What the strip asks of each tab it renders. */
export interface PageTabProps {
  /** 0 for the one tab the row's tab stop lands on, -1 for the rest. */
  tabIndex: 0 | -1;
}

/** What the arrow keys move between: tabs, and group chips (DSK-262). */
const STRIP_STOPS = '[data-tab-key], [data-group-chip]';

/** The top-level item showing `activeId`: itself, or the family it belongs to. */
function itemShowing(items: PageTabStripItem[], activeId: string | null): string | null {
  if (activeId === null) return null;
  const holds = (item: PageTabStripItem): boolean =>
    item.id === activeId || (item.children ?? []).some(holds);
  return items.find(holds)?.id ?? null;
}

/** The tab with this key in the row, if it's drawn. */
function tabIn(row: HTMLElement, key: string | null): HTMLElement | null {
  if (!key) return null;
  const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(key) : key;
  return row.querySelector<HTMLElement>(`[data-tab-key="${escaped}"]`);
}

export function PageTabStrip({
  items,
  activeId,
  onSelect,
  renderTab,
  onAdd,
  addDisabled,
  addTitle,
  addLabel,
  addExpanded,
  trailing,
  className,
  ariaLabel,
  multiselectable,
}: PageTabStripProps) {
  const { isTouch } = useBreakpoint();
  // One tab stop for the row (DSK-260): the tab showing the current page, else the first.
  const stopId = itemShowing(items, activeId) ?? items[0]?.id ?? null;
  /**
   * Adding a page is a WRITE, so a view-only document gets no add button.
   * Gated here rather than by each consumer, because a per-consumer guard is
   * the exact pattern that let a view-only document offer it (the JP-457
   * lesson): the rule lived in one predicate while the decision to consult it
   * lived at every call site.
   */
  const docReadOnly = useActiveDocReadOnly();
  const scrollRef = useRef<HTMLDivElement>(null);

  // The current page, and the item showing it, for the resize observer, which outlives a render.
  const shownIdRef = useRef(stopId);
  shownIdRef.current = itemShowing(items, activeId);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  /** Scroll the row, and only the row, until the current page's tab is in view. */
  const revealShown = useCallback(() => {
    const row = scrollRef.current;
    if (!row) return;
    // The page's own tab (in a group, it may be the only one shown), else its item's.
    const tab = tabIn(row, activeIdRef.current) ?? tabIn(row, shownIdRef.current);
    if (!tab) return;
    const t = tab.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (t.left < r.left) row.scrollLeft -= r.left - t.left;
    else if (t.right > r.right) row.scrollLeft += Math.min(t.right - r.right, t.left - r.left);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // A row that changes width (a window resized, a panel opened, a font
    // loaded) keeps the current page's tab in view (DSK-260).
    const ro = new ResizeObserver(() => revealShown());
    ro.observe(el);
    return () => ro.disconnect();
  }, [revealShown, items]);

  // Keep the current tab visible as pages open.
  useEffect(() => {
    const row = scrollRef.current;
    if (!row || !activeId) return;
    tabIn(row, activeId)?.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [activeId, items]);

  // Arrow keys, Home and End move between tabs and group chips; Enter or
  // Space opens the tab focused (DSK-260), and a chip's own click folds its
  // group (DSK-262). The menu key and Shift+F10 open a tab's page menu, which
  // the tab handles itself.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      if (target.closest('input, textarea')) return; // renaming
      const tab = target.closest<HTMLElement>(STRIP_STOPS);
      const row = scrollRef.current;
      if (!tab || !row || target !== tab) return;
      const tabs = Array.from(row.querySelectorAll<HTMLElement>(STRIP_STOPS));
      const at = tabs.indexOf(tab);
      let next: HTMLElement | undefined;
      if (e.key === 'ArrowRight') next = tabs[at + 1];
      else if (e.key === 'ArrowLeft') next = tabs[at - 1];
      else if (e.key === 'Home') next = tabs[0];
      else if (e.key === 'End') next = tabs[tabs.length - 1];
      else if (e.key === 'Enter' || e.key === ' ') {
        const key = tab.dataset['tabKey'];
        if (!key) return; // a group chip: its click folds the group
        e.preventDefault();
        onSelect(key);
        return;
      } else return;
      e.preventDefault();
      next?.focus();
      next?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    },
    [onSelect]
  );

  const addText = addTitle ?? 'Add page';

  return (
    <div
      className={`page-tab-strip ${isTouch ? 'page-tab-strip--touch' : ''} ${className ?? ''}`.replace(/\s+/g, ' ').trim()}
    >
      <div
        className="page-tab-strip-scroll"
        ref={scrollRef}
        role="tablist"
        aria-label={ariaLabel}
        aria-multiselectable={multiselectable || undefined}
        onKeyDown={handleKeyDown}
      >
        {items.map((item, index) => renderTab(item, index, { tabIndex: item.id === stopId ? 0 : -1 }))}
      </div>

      {onAdd && !docReadOnly && (
        <button
          type="button"
          className={`page-tab-strip-add ${addLabel ? 'page-tab-strip-add--labelled' : ''}`.trim()}
          onClick={(e) => onAdd(e.currentTarget.getBoundingClientRect())}
          aria-disabled={addDisabled}
          aria-haspopup={addExpanded === undefined ? undefined : 'menu'}
          aria-expanded={addExpanded}
          data-disabled={addDisabled || undefined}
          title={addText}
          aria-label={addText}
        >
          <Icon icon={Plus} size={16} />
          {addLabel && <span className="page-tab-strip-add-label">{addLabel}</span>}
        </button>
      )}

      {trailing && <div className="page-tab-strip-trailing">{trailing}</div>}
    </div>
  );
}
