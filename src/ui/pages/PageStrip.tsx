/**
 * The page strip (DSK-263): every page of the document in one row under the
 * top bar, in all four layouts, the way a browser's tabs sit above whatever
 * the window shows. The layout still decides what's on screen; the strip only
 * chooses the page, and the page opens in the view it needs ({@link openPage}).
 *
 * - Writing pages come first, then the diagrams after a divider: the order
 *   the PDF prints them in.
 * - A tab is lit while its page is on screen, so where the text and the canvas
 *   both show, both tabs light up.
 * - Tabs share the width; the lit tabs keep their whole names.
 * - "+ Page" asks whether you want writing or a diagram ({@link addPageEntries}).
 * - All pages lists every page, with search ({@link AllPagesMenu}).
 * - The sidebar button shows the pages in the Pages sidebar instead: docked in
 *   the strip's place on a wide window, over the page on a narrower one
 *   ({@link pagesPlacement}).
 * - In Relaxed, full screen for the text is the last button.
 *
 * Each kind's tabs (rename, menus, groups, drag) live in
 * {@link useWritingTabs} and {@link useDiagramTabs}; App mounts the strip
 * where {@link pagesPlacement} says, and full screen hides it.
 */

import { Fragment, useEffect, useRef, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { Icon } from '../icons';
import { PageTabStrip } from '../components/PageTabStrip';
import { DropdownMenu } from '../components/DropdownMenu';
import { useIntegrationHubStore } from '../../store/integrationHubStore';
import { useSessionStore } from '../../store/sessionStore';
import { FullScreenToggle } from '../layout/FullScreenToggle';
import { paneBand } from '../layout/modes';
import { useBreakpoint } from '../layout/useBreakpoint';
import { useLayoutActions } from '../layout/useLayout';
import { useMobileAdaptation } from '../layout/useMobileAdaptation';
import { addPageEntries } from './addPageEntries';
import { AllPagesMenu } from './AllPagesMenu';
import { openPage } from './openPage';
import { sidebarDocks } from './pagesPlacement';
import { useLitPages } from './pagesOnScreen';
import type { PageRef } from './pageSequence';
import { RENAME_PAGE } from './renamePage';
import { parseTabKey, tabKey } from './tabKey';
import { useDiagramTabs } from './useDiagramTabs';
import { useWritingTabs } from './useWritingTabs';
import './PageStrip.css';

/** Open the page a tab key names. */
function openKey(key: string): void {
  const { kind, id } = parseTabKey(key);
  openPage(kind, id);
}

export function PageStrip() {
  const lit = useLitPages();
  const writing = useWritingTabs(lit.prose);
  const diagrams = useDiagramTabs(lit.canvas);
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const partsRef = useRef({ writing, diagrams });
  partsRef.current = { writing, diagrams };

  // Warm the integration hub as soon as the strip exists, so "+ Page" lists
  // the connected sources on the first click rather than the second
  // (prefetch, not await: a network round-trip must never sit in front of
  // adding a page; the store coalesces calls and caches with a TTL).
  useEffect(() => {
    void useIntegrationHubStore.getState().ensureLoaded();
  }, []);

  // F2 from anywhere (`page.rename`): rename inline when the page's tab is drawn.
  useEffect(() => {
    const onRename = (e: Event) => {
      const { kind, id } = (e as CustomEvent<PageRef>).detail;
      const key = tabKey(kind, id);
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(key) : key;
      if (!rootRef.current?.querySelector(`[data-tab-key="${escaped}"]`)) return;
      const part = kind === 'prose' ? partsRef.current.writing : partsRef.current.diagrams;
      const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (part.startRename(id, from)) e.preventDefault();
    };
    window.addEventListener(RENAME_PAGE, onRename);
    return () => window.removeEventListener(RENAME_PAGE, onRename);
  }, []);

  const items = [...writing.items, ...diagrams.items];
  const firstDiagram = writing.items.length;
  const litKeys = new Set<string>();
  if (lit.prose) litKeys.add(tabKey('prose', lit.prose));
  if (lit.canvas) litKeys.add(tabKey('canvas', lit.canvas));
  const current = lit.current ? tabKey(lit.current.kind, lit.current.id) : null;

  return (
    <div className="page-strip" ref={rootRef} data-focus-region="pages">
      <PageTabStrip
        className="page-strip-row"
        ariaLabel="Pages"
        items={items}
        activeId={current}
        multiselectable={litKeys.size > 1}
        onSelect={openKey}
        renderTab={(item, index, tab) => {
          if (index < firstDiagram) return writing.renderTab(item, tab, index === firstDiagram - 1);
          const rendered = diagrams.renderTab(item, tab, index === items.length - 1);
          if (index !== firstDiagram) return rendered;
          return (
            <Fragment key={`${item.id}-divider`}>
              {/* Writing pages, then diagrams: the order they print in. */}
              <span className="page-strip-divider" aria-hidden="true" />
              {rendered}
            </Fragment>
          );
        }}
        onAdd={(rect) => setAddMenu(rect ? { x: rect.left, y: rect.bottom + 4 } : null)}
        addExpanded={addMenu !== null}
        addLabel="Page"
        addTitle="Add a page"
        trailing={
          <>
            <AllPagesMenu items={items} lit={litKeys} onPick={openKey} />
            <PagesSidebarButton />
            <FullScreenToggle />
          </>
        }
      />
      {addMenu && (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) setAddMenu(null);
          }}
          anchorPoint={addMenu}
          sheetTitle="Add a page"
          entries={addPageEntries()}
        />
      )}
      {writing.overlays}
      {diagrams.overlays}
    </div>
  );
}

/**
 * Show the pages in the Pages sidebar: docked in the strip's place where the
 * window has room (turned on for this layout), else over the page until one
 * is picked.
 */
function PagesSidebarButton() {
  const band = paneBand(useBreakpoint());
  const { mobileActive } = useMobileAdaptation();
  const overlayOpen = useSessionStore((s) => s.pagesOverlayOpen);
  const setOverlayOpen = useSessionStore((s) => s.setPagesOverlayOpen);
  const { setPanelVisible } = useLayoutActions();
  const docks = sidebarDocks(band, mobileActive);
  return (
    <button
      type="button"
      className="page-strip-tool"
      aria-label="Pages sidebar"
      title={docks ? 'Show the pages in a sidebar' : 'Show the pages in a list'}
      aria-expanded={docks ? undefined : overlayOpen}
      onClick={() => (docks ? setPanelVisible('navigator', true) : setOverlayOpen(!overlayOpen))}
    >
      <Icon icon={PanelLeft} size={16} />
    </button>
  );
}
