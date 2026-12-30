/**
 * All pages (DSK-263): every page of the document in one list, with search,
 * from the end of the page strip. It replaces the strip's old overflow menu,
 * and is how a page scrolled out of the row, or folded into a group, is found
 * without the Pages sidebar.
 *
 * The list is in strip order: writing pages, with subpages indented under
 * their page, then diagrams. Typing filters it to the pages whose names match.
 * The search field keeps focus throughout (a combobox): ↑ and ↓ move through
 * the list, Enter opens the page, Escape closes.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Icon } from '../icons';
import { Popover } from '../components/Popover';
import type { PageTabStripItem } from '../components/PageTabStrip';
import { useBreakpoint } from '../layout/useBreakpoint';
import { PageKindIcon } from './PageKindIcon';
import { parseTabKey } from './tabKey';
import './AllPagesMenu.css';

interface AllPagesMenuProps {
  /** The strip's items: writing pages (a group's other pages as its children), then diagrams. */
  items: readonly PageTabStripItem[];
  /** The keys of the tabs lit in the strip. */
  lit: ReadonlySet<string>;
  /** Open the page a key names. */
  onPick: (key: string) => void;
}

interface Row {
  item: PageTabStripItem;
  depth: number;
}

/** The items flattened depth-first, with each one's depth. */
function flatten(items: readonly PageTabStripItem[], depth = 0): Row[] {
  return items.flatMap((item) => [{ item, depth }, ...flatten(item.children ?? [], depth + 1)]);
}

export function AllPagesMenu({ items, lit, onPick }: AllPagesMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  const close = (refocus: boolean) => {
    setAnchor(null);
    if (refocus) triggerRef.current?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="page-strip-tool"
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label="All pages"
        title="All pages"
        onClick={() => setAnchor(anchor ? null : (triggerRef.current?.getBoundingClientRect() ?? null))}
      >
        <Icon icon={ChevronDown} size={16} />
      </button>
      {anchor && (
        <Popover anchor={anchor} align="right" label="All pages" triggerRef={triggerRef} onClose={() => close(false)}>
          <AllPagesList
            items={items}
            lit={lit}
            onPick={(key) => {
              close(false);
              onPick(key);
            }}
            onCancel={() => close(true)}
          />
        </Popover>
      )}
    </>
  );
}

interface AllPagesListProps {
  items: readonly PageTabStripItem[];
  lit: ReadonlySet<string>;
  onPick: (key: string) => void;
  onCancel: () => void;
}

/** The searchable list inside All pages. Exported for its tests. */
export function AllPagesList({ items, lit, onPick, onCancel }: AllPagesListProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const { isTouch } = useBreakpoint();
  const inputRef = useRef<HTMLInputElement>(null);

  // The field is what the keys are for. Focused a frame after opening: the
  // popover stays hidden until it has measured itself, and a hidden field
  // can't take focus (so `autoFocus` would be lost). On touch it would pop the
  // keyboard over the list, so it waits to be tapped there.
  useEffect(() => {
    if (isTouch) return undefined;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [isTouch]);

  const all = useMemo(() => flatten(items), [items]);
  const q = query.trim().toLowerCase();
  // While searching, the matches are listed flat: an indent under a parent that isn't shown means nothing.
  const rows: Row[] = q ? all.filter((r) => r.item.label.toLowerCase().includes(q)).map((r) => ({ ...r, depth: 0 })) : all;
  const at = Math.min(active, Math.max(rows.length - 1, 0));
  const optionId = (index: number) => `${listId}-${index}`;

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(Math.min(at + 1, rows.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(Math.max(at - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const row = rows[at];
      if (row) onPick(row.item.id);
    } else if (e.key === 'Escape') {
      // Handled here, so focus goes back to the button: the popover's own
      // Escape can't tell it from a click elsewhere.
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  let lastKind: string | null = null;

  return (
    <div className="all-pages">
      <input
        ref={inputRef}
        type="search"
        className="all-pages-search"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={rows.length > 0 ? optionId(at) : undefined}
        aria-label="Find a page"
        placeholder="Find a page"
        autoComplete="off"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="all-pages-list" id={listId} role="listbox" aria-label="Pages">
        {rows.length === 0 && <p className="all-pages-empty">No page matches</p>}
        {rows.map((row, index) => {
          const { kind } = parseTabKey(row.item.id);
          // The two kinds' heads, when the whole list shows.
          const head = !q && kind !== lastKind ? (kind === 'prose' ? 'Writing' : 'Diagrams') : null;
          lastKind = kind;
          return (
            <div key={row.item.id} className="all-pages-run" role="presentation">
              {head && (
                <div className="all-pages-head" role="presentation">
                  {head}
                </div>
              )}
              <div
                id={optionId(index)}
                role="option"
                aria-selected={index === at}
                className={`all-pages-row${index === at ? ' is-active' : ''}${lit.has(row.item.id) ? ' is-lit' : ''}`}
                style={row.depth > 0 ? { paddingLeft: 8 + row.depth * 14 } : undefined}
                // Keep focus in the field; the click alone picks.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => onPick(row.item.id)}
              >
                {row.item.color ? (
                  <span className="all-pages-dot" style={{ backgroundColor: row.item.color }} aria-hidden="true" />
                ) : (
                  <span className="all-pages-icon" aria-hidden="true">
                    {row.item.icon ?? <PageKindIcon kind={kind} />}
                  </span>
                )}
                <span className="all-pages-label">{row.item.label}</span>
                {/* Said in words too: a match list mixes both kinds. */}
                {q && <span className="all-pages-kind">{kind === 'prose' ? 'Writing' : 'Diagram'}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
