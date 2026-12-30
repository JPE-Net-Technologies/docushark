/**
 * The page bar (DSK-261): a phone's way through the pages, in place of the tab
 * rows. It shows the page you're on and where it sits; the arrows step through
 * every page, writing pages then diagrams, and the name opens the Pages sheet,
 * where every page can be found, added, reordered and managed.
 *
 * It shows in Relaxed wherever the panes are laid out narrow: a phone standing
 * up, a phone on its side, or a small window (`usePageBar`). One page
 * shows at a time there, and a page opens in the view it needs ({@link openPage}).
 *
 * The name is drawn as a button, with a chevron, because tapping it is the way
 * to every page; a writing page's color shows in place of its icon, as on its
 * tab, since a phone has no tabs to show it.
 */

import { useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { Icon } from '../icons';
import { MobileSheet } from './MobileSheet';
import { NavigatorPanel } from '../NavigatorPanel';
import { openPage } from '../pages/openPage';
import { pageLabel } from '../pages/pageLabel';
import { PageKindIcon } from '../pages/PageKindIcon';
import { indexInSequence, usePageSequence, type PageRef } from '../pages/pageSequence';
import { useProsePageHeadings } from '../pages/useProsePageHeadings';
import { buildPageFamilyIndex } from '../../services/pageFamilies';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import './MobilePageBar.css';

interface MobilePageBarProps {
  /** A control at the bar's end, such as the writing view's full screen. */
  trailing?: ReactNode;
}

export function MobilePageBar({ trailing }: MobilePageBarProps) {
  const focus = useSessionStore((s) => s.relaxedFocus);
  const prosePages = useRichTextPagesStore((s) => s.pages);
  const proseOrder = useRichTextPagesStore((s) => s.pageOrder);
  const proseActive = useRichTextPagesStore((s) => s.activePageId);
  const canvasPages = usePageStore((s) => s.pages);
  const canvasActive = usePageStore((s) => s.activePageId);
  const headings = useProsePageHeadings();
  const sequence = usePageSequence();
  const [sheetOpen, setSheetOpen] = useState(false);

  const familyIndex = useMemo(() => buildPageFamilyIndex(prosePages, proseOrder), [prosePages, proseOrder]);

  const labelOf = (page: PageRef): string =>
    page.kind === 'prose'
      ? pageLabel('prose', prosePages[page.id]?.name ?? '', headings[page.id])
      : pageLabel('canvas', canvasPages[page.id]?.name ?? '');

  // One page shows at a time: the diagram in the canvas view, else the writing page.
  const current: PageRef | null =
    focus === 'diagram'
      ? canvasActive
        ? { kind: 'canvas', id: canvasActive }
        : null
      : proseActive
        ? { kind: 'prose', id: proseActive }
        : null;
  const index = indexInSequence(sequence, current);
  const prev = index > 0 ? sequence[index - 1] : undefined;
  const next = index >= 0 ? sequence[index + 1] : undefined;
  const label = current ? labelOf(current) : '';
  // A subpage says which page it belongs to.
  const parentId = current?.kind === 'prose' ? familyIndex.parentOf.get(current.id) : undefined;
  const parentLabel = parentId !== undefined ? labelOf({ kind: 'prose', id: parentId }) : null;
  const where = index >= 0 ? `${index + 1} of ${sequence.length}` : '';
  // A writing page's color shows in place of its icon, as on its tab.
  const color = current?.kind === 'prose' && !prosePages[current.id]?.mirror ? prosePages[current.id]?.color : undefined;

  return (
    <nav className="mobile-page-bar" aria-label="Pages">
      <button
        type="button"
        className="mobile-page-bar-step"
        disabled={!prev}
        onClick={() => prev && openPage(prev.kind, prev.id)}
        aria-label={prev ? `Previous page: ${labelOf(prev)}` : 'Previous page'}
      >
        <Icon icon={ChevronLeft} size={20} />
      </button>
      <button
        type="button"
        className="mobile-page-bar-page"
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        onClick={() => setSheetOpen(true)}
        aria-label={`${parentLabel ? `${parentLabel} › ` : ''}${label}${where ? `, ${where}` : ''}. Show all pages`}
      >
        {color ? (
          <span className="mobile-page-bar-color" style={{ backgroundColor: color }} aria-hidden="true" />
        ) : (
          current && <PageKindIcon kind={current.kind} size={15} />
        )}
        {parentLabel && <span className="mobile-page-bar-parent">{parentLabel} ›</span>}
        <span className="mobile-page-bar-name">{label}</span>
        {where && <span className="mobile-page-bar-where">{where}</span>}
        {/* Says the name opens something: every page, in the Pages sheet. */}
        <Icon icon={ChevronDown} size={16} className="mobile-page-bar-chevron" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="mobile-page-bar-step"
        disabled={!next}
        onClick={() => next && openPage(next.kind, next.id)}
        aria-label={next ? `Next page: ${labelOf(next)}` : 'Next page'}
      >
        <Icon icon={ChevronRight} size={20} />
      </button>
      {trailing}

      {sheetOpen && (
        <MobileSheet
          placement="bottom"
          title="Pages"
          subtitle={`${sequence.length} page${sequence.length === 1 ? '' : 's'}`}
          onClose={() => setSheetOpen(false)}
          className="pages-sheet"
          // Pages stays open while you rename, color or delete from it, so
          // the dialog and the Undo those open must show over it.
          layer="surface"
        >
          <NavigatorPanel variant="sheet" onPick={() => setSheetOpen(false)} />
        </MobileSheet>
      )}
    </nav>
  );
}
