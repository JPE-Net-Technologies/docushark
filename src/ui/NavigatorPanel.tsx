/**
 * NavigatorPanel (JP-475), shown as **Pages** (DSK-263) — the sidebar view of
 * the document's pages, the same pages the page strip shows, with the full
 * tree. Turned on per layout (it replaces the strip where the window docks
 * it, and opens over the page where it doesn't; see `pagesPlacement`), and
 * the phone's Pages sheet (`variant="sheet"`).
 *
 * Two sections, matching how export actually works (prose and canvas are two
 * independent `pageOrder` sequences in the PDF pipeline):
 *  - Prose pages: top-level rows in physical order; a family root renders its
 *    LOGICAL descendants indented beneath it, and the whole block drags as one
 *    unit (a ReorderableList row = one top-level block). Mirror rows carry the
 *    provider glyph, staleness, and a kebab of mirror actions — including the
 *    per-SUBPAGE actions the tab bar cannot offer (its context menu binds to
 *    the root tab).
 *  - Canvas pages: flat list, reorder + jump.
 *
 * Provider-agnostic by construction: everything rendered comes from page
 * mirror state + integrationHubStore labels. Reordering touches ONLY the
 * physical order; "Match structure" normalizes it to the logical tree
 * (depth-first) — the repair for user-scattered families.
 *
 * ## Reading the hierarchy
 *
 * Depth is drawn, not padded: a row at depth d renders d guide columns, each a
 * hairline rail, so sibling sets line up on a shared spine and the row's own
 * background still spans the full panel width. The guides along the path to the
 * ACTIVE page render lit — in a 25-page family scrolled past its root, the lit
 * spine is what tells you which branch you are inside. That is the one loud
 * thing here; everything else stays quiet on purpose:
 *
 *  - No elbow connectors. Continuous rails read faster and cost less ink.
 *  - Descendants drop the provider glyph, which the root already established.
 *    A glyph on a descendant therefore means its provider DIFFERS from its
 *    root's — the only case where repeating it is news rather than noise.
 *
 * Branch collapse is deliberately ephemeral (local state, not
 * `uiPreferencesStore`): persisting it would cost a store version bump and a
 * migration for a preference that is one click to re-establish.
 */
import { useCallback, useMemo, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ChevronRight,
  MoreHorizontal,
  PanelTop,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { Icon } from './icons';

import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { providerLabel, useIntegrationHubStore } from '../store/integrationHubStore';
import { useNotificationStore } from '../store/notificationStore';
import {
  buildPageFamilyIndex,
  descendantEntries,
  familyBlock,
  isFamilyRoot,
} from '../services/pageFamilies';
import { refreshMirrorPage } from '../services/mirrorPageService';
import { canDeletePage, canDeletePages, requestPageDelete, usePendingDeleteIds } from '../store/pendingPageDeleteStore';
import { openIngestSubpages } from '../services/integrationActions';
import { ProviderIcon } from './integrations/ProviderIcon';
import { ReorderableList, type ReorderHandleProps } from './properties/ReorderableList';
import { RowGrip } from './components/RowGrip';
import { DropdownMenu, menuAction, type DropdownMenuEntry } from './components/DropdownMenu';
import { promptDialog } from './confirm/confirmStore';
import { useLayoutActions } from './layout/useLayout';
import { useSessionStore } from '../store/sessionStore';
import { duplicateDiagramPage } from './pages/duplicateDiagramPage';
import { addPageEntries } from './pages/addPageEntries';
import { useLitPages } from './pages/pagesOnScreen';
import { useActiveDocReadOnly } from '../store/documentRegistry';
import { addPage } from './pages/addPage';
import { openPage } from './pages/openPage';
import { pageLabel, type PageKind } from './pages/pageLabel';
import { PageKindIcon } from './pages/PageKindIcon';
import { mirrorPageMenuEntries, pageMenuEntries, type PageMoveOptions } from './pages/PageMenu';
import { useProsePageHeadings } from './pages/useProsePageHeadings';
import { proseGroupMenu } from './pages/pageGroups';
import { duplicateWritingPage } from './pages/duplicateWritingPage';
import { PanelUnpinButton } from './layout/PanelUnpinButton';
import './NavigatorPanel.css';

/** Width of one guide column. Also the twisty's box, so a branch toggle costs
 *  no horizontal room beyond the indent it already occupies. */
const INDENT_PX = 14;

/** Compact staleness for a mirror row ("23m", "5d") — the row is 260px wide
 *  and the page name always wins; the title attr carries the sentence. */
function syncedShort(syncedAt: number, now = Date.now()): string {
  const mins = Math.max(0, Math.floor((now - syncedAt) / 60_000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Same pacing as batch ingest — provider rate limits, no retry infra. */
const REFRESH_DELAY_MS = 350;

/** Which list a right-clicked row belongs to — the two sections have different
 *  stores and therefore different action sets. */
type RowKind = PageKind;

export interface NavigatorPanelProps {
  /**
   * `panel` (default): the Pages sidebar, docked, flying out, or over the
   * page; it has a header with "+ Page" and Show as tabs. `sheet`: the
   * phone's Pages sheet (DSK-261), which adds a search and a "+ Page" footer,
   * and closes once a page is chosen.
   */
  variant?: 'panel' | 'sheet';
  /** A page was chosen, so a sheet can close. */
  onPick?: () => void;
  /**
   * Docked beside the page, rather than flying out or laid over it: pinned
   * there, its header offers Unpin (DSK-301). Over the page, unpinning would
   * change nothing you can see.
   */
  docked?: boolean;
}

interface RowMenuTarget {
  kind: RowKind;
  pageId: string;
  x: number;
  y: number;
}

export function NavigatorPanel({ variant = 'panel', onPick, docked = false }: NavigatorPanelProps = {}) {
  const { pages, pageOrder, activePageId, movePages, renamePage, setPageColor } = useRichTextPagesStore();
  const readOnly = useActiveDocReadOnly();
  const asSheet = variant === 'sheet';
  const canvasPages = usePageStore((s) => s.pages);
  const canvasOrder = usePageStore((s) => s.pageOrder);
  // A row is lit while its page is on screen, as its tab is (DSK-263).
  const lit = useLitPages();
  const reorderCanvas = usePageStore((s) => s.reorderPages);
  const renameCanvasPage = usePageStore((s) => s.renamePage);
  const hub = useIntegrationHubStore((s) => s.hub);
  const hidden = usePendingDeleteIds();
  const headings = useProsePageHeadings();

  // Pages waiting out a delete's Undo are gone from the lists (DSK-260); a
  // page's subpages wait with it, since deleting a page deletes them (DSK-262).
  const proseOrder = useMemo(() => pageOrder.filter((id) => !hidden.has(id)), [pageOrder, hidden]);
  const visibleCanvasOrder = useMemo(() => canvasOrder.filter((id) => !hidden.has(id)), [canvasOrder, hidden]);
  const proseLabel = useCallback(
    (pageId: string) => pageLabel('prose', pages[pageId]?.name ?? '', headings[pageId]),
    [pages, headings],
  );
  const canvasLabel = useCallback(
    (pageId: string) => pageLabel('canvas', canvasPages[pageId]?.name ?? ''),
    [canvasPages],
  );

  const { setPanelVisible } = useLayoutActions();

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [rowMenu, setRowMenu] = useState<RowMenuTarget | null>(null);
  // The sheet's search, and its "+ Page" asking which kind (DSK-261).
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);

  const familyIndex = useMemo(() => buildPageFamilyIndex(pages, proseOrder), [pages, proseOrder]);
  const topLevel = useMemo(
    () => proseOrder.filter((id) => pages[id] !== undefined && isFamilyRoot(familyIndex, id)),
    [proseOrder, pages, familyIndex],
  );
  const blocks = useMemo(
    () => topLevel.map((id) => (familyIndex.childrenOf.has(id) ? familyBlock(familyIndex, proseOrder, id) : [id])),
    [topLevel, familyIndex, proseOrder],
  );

  /** Ancestors of a page, root-first — index `c` is the ancestor at depth `c`,
   *  which is exactly the guide column that represents it. */
  const ancestorsOf = useCallback(
    (pageId: string): string[] => {
      const chain: string[] = [];
      let cur = familyIndex.parentOf.get(pageId);
      // `parentOf` already drops cyclic edges; the seen-check is belt-and-braces
      // so a malformed index can never spin here.
      while (cur !== undefined && !chain.includes(cur)) {
        chain.unshift(cur);
        cur = familyIndex.parentOf.get(cur);
      }
      return chain;
    },
    [familyIndex],
  );

  /** The active page plus every ancestor of it — the ids whose guide columns
   *  render lit. */
  const litPath = useMemo(() => {
    const set = new Set<string>();
    if (activePageId === null) return set;
    set.add(activePageId);
    let cur = familyIndex.parentOf.get(activePageId);
    while (cur !== undefined && !set.has(cur)) {
      set.add(cur);
      cur = familyIndex.parentOf.get(cur);
    }
    return set;
  }, [activePageId, familyIndex]);

  /** Descendants of a root that survive the collapse state. Reordering is
   *  unaffected: drag still moves the whole `familyBlock`, hidden rows and all. */
  const visibleDescendants = useCallback(
    (rootId: string) =>
      descendantEntries(familyIndex, rootId).filter(
        ({ pageId }) => !ancestorsOf(pageId).some((a) => collapsedIds.has(a)),
      ),
    [familyIndex, ancestorsOf, collapsedIds],
  );

  const toggleCollapsed = useCallback((pageId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  }, []);

  /** Providers with at least one mirror page in this document. */
  const docProviders = useMemo(() => {
    const set = new Set<string>();
    for (const id of pageOrder) {
      const m = pages[id]?.mirror;
      if (m) set.add(m.provider);
    }
    return [...set];
  }, [pages, pageOrder]);

  const handleTopLevelReorder = (fromIndex: number, toIndex: number) => {
    const moved = blocks[fromIndex];
    if (!moved) return;
    // The block lands before the first page of the block now at the target
    // position, counted in the whole order with the moved pages taken out
    // (movePages' convention): pages waiting out a delete's Undo are hidden
    // here but still in the order.
    const rest = blocks.filter((_, i) => i !== fromIndex);
    const itemTo = Math.max(0, Math.min(toIndex, rest.length));
    const remaining = pageOrder.filter((id) => !moved.includes(id));
    const before = rest[itemTo]?.[0];
    movePages(moved, before === undefined ? remaining.length : remaining.indexOf(before));
  };

  /** Normalize physical order to the logical tree: each root block (root plus
   *  ALL logical descendants — strays pulled home) moves to the end in current
   *  top-level order, so the result reads depth-first. */
  const handleOrderToStructure = () => {
    for (const rootId of topLevel) {
      const ids = [rootId, ...descendantEntries(familyIndex, rootId).map((e) => e.pageId)];
      movePages(ids, useRichTextPagesStore.getState().pageOrder.length);
    }
  };

  const handleRefreshAll = async (provider: string) => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    const notifications = useNotificationStore.getState();
    const targets = useRichTextPagesStore
      .getState()
      .pageOrder.filter((id) => useRichTextPagesStore.getState().pages[id]?.mirror?.provider === provider);
    let ok = 0;
    let failed = 0;
    for (const id of targets) {
      try {
        if (ok + failed > 0) await new Promise((r) => setTimeout(r, REFRESH_DELAY_MS));
        await refreshMirrorPage(id);
        ok += 1;
      } catch {
        failed += 1;
      }
    }
    setRefreshingAll(false);
    if (failed > 0) notifications.error(`Refreshed ${ok} page(s); ${failed} failed.`);
    else notifications.success(`Refreshed ${ok} page(s) from ${providerLabel(hub, provider)}.`);
  };

  /** Rename via the shared prompt dialog — the row is 260px wide and an inline
   *  editor there fights the guides for space. */
  const promptRename = (currentName: string, apply: (name: string) => void) => {
    void promptDialog({
      title: 'Rename page',
      label: 'Page name',
      initialValue: currentName,
      confirmLabel: 'Rename',
    }).then((name) => {
      if (name !== null) apply(name);
    });
  };

  /** Mirror-specific actions, appended to a mirror page's menu: the same
   *  builder the tab strip uses (DSK-260). */
  const mirrorMenuEntries = (pageId: string): DropdownMenuEntry[] => {
    const m = pages[pageId]?.mirror;
    return m ? mirrorPageMenuEntries(pageId, m, () => openIngestSubpages(pageId)) : [];
  };

  /** Rename from what the row shows; unchanged text leaves a default name as it is. */
  const renameFrom = (shown: string, apply: (name: string) => void) =>
    promptRename(shown, (name) => {
      const value = name.trim();
      if (value && value !== shown) apply(value);
    });

  /** Choosing a page opens it in the view it needs (DSK-261, DSK-263); a sheet
   *  then closes, and so does the sidebar over the page. */
  const open = (kind: RowKind, pageId: string) => {
    openPage(kind, pageId);
    onPick?.();
  };

  /** Reorder diagrams. reorderPages replaces the whole order, so build it from
   *  the whole order: a page waiting out a delete's Undo is hidden here but
   *  must stay in it (DSK-260). */
  const reorderDiagram = (from: number, to: number) => {
    const moved = visibleCanvasOrder[from];
    if (moved === undefined) return;
    const before = visibleCanvasOrder.filter((_, i) => i !== from)[to];
    const next = canvasOrder.filter((id) => id !== moved);
    next.splice(before === undefined ? next.length : next.indexOf(before), 0, moved);
    reorderCanvas(next);
  };

  /** Move to…: after another top-level page (a family moves whole), or to the
   *  start. A subpage stays with its page, so it has no Move to…. */
  const proseMove = (pageId: string): PageMoveOptions | undefined => {
    const from = topLevel.indexOf(pageId);
    if (from < 0) return undefined;
    const others = topLevel.filter((id) => id !== pageId);
    return {
      targets: others.map((id) => ({ id, label: proseLabel(id) })),
      currentAfter: topLevel[from - 1] ?? null,
      onMove: (afterId) => handleTopLevelReorder(from, afterId === null ? 0 : others.indexOf(afterId) + 1),
    };
  };

  const canvasMove = (pageId: string): PageMoveOptions | undefined => {
    const from = visibleCanvasOrder.indexOf(pageId);
    if (from < 0) return undefined;
    const others = visibleCanvasOrder.filter((id) => id !== pageId);
    return {
      targets: others.map((id) => ({ id, label: canvasLabel(id) })),
      currentAfter: visibleCanvasOrder[from - 1] ?? null,
      onMove: (afterId) => reorderDiagram(from, afterId === null ? 0 : others.indexOf(afterId) + 1),
    };
  };

  /** One menu per prose row, built as the tabs build theirs (DSK-261), and
   *  shared by the kebab and the right-click menu so the two can never drift.
   *  A mirrored page follows its source: no rename or color. A view-only
   *  document offers Open alone. */
  const proseMenuEntries = (pageId: string): DropdownMenuEntry[] => {
    const page = pages[pageId];
    if (!page) return [];
    const hasChildren = (familyIndex.childrenOf.get(pageId) ?? []).length > 0;
    const ownName = !readOnly && !page.mirror;
    // Add a subpage, Subpage of… and Move out of, and what Delete takes: the
    // same as on the page's tab (DSK-262).
    const groupMenu = proseGroupMenu(pages, familyIndex, proseOrder, pageId, proseLabel, readOnly, (id) => open('prose', id));
    return pageMenuEntries({
      onOpen: () => open('prose', pageId),
      onRename: ownName ? () => renameFrom(proseLabel(pageId), (name) => renamePage(pageId, name)) : undefined,
      renameInDialog: true,
      color: ownName ? { current: page.color, onPick: (color) => setPageColor(pageId, color) } : undefined,
      onAddSubpage: groupMenu.onAddSubpage,
      group: groupMenu.group,
      // The copy, with copies of its subpages, opens, as from a tab (DSK-281).
      onDuplicate: readOnly
        ? undefined
        : () => {
            const copy = duplicateWritingPage(pageId);
            if (copy) open('prose', copy);
          },
      move: readOnly ? undefined : proseMove(pageId),
      extra: hasChildren
        ? [
            menuAction({
              id: 'collapse',
              label: collapsedIds.has(pageId) ? 'Expand subpages' : 'Collapse subpages',
              onSelect: () => toggleCollapsed(pageId),
            }),
          ]
        : undefined,
      mirror: readOnly ? undefined : mirrorMenuEntries(pageId),
      // Undo for ten seconds, in place of a confirmation (DSK-260); the last
      // page of a kind can't go, and the menu says so. Its subpages go with
      // it, under the same Undo (DSK-262).
      onDelete: readOnly
        ? undefined
        : () => requestPageDelete('prose', pageId, proseLabel(pageId), groupMenu.deleteIds.slice(1)),
      canDelete: canDeletePages('prose', groupMenu.deleteIds),
      subpageCount: groupMenu.deleteIds.length - 1,
    });
  };

  const canvasMenuEntries = (pageId: string): DropdownMenuEntry[] => {
    if (!canvasPages[pageId]) return [];
    return pageMenuEntries({
      onOpen: () => open('canvas', pageId),
      onRename: readOnly
        ? undefined
        : () => renameFrom(canvasLabel(pageId), (name) => renameCanvasPage(pageId, name)),
      renameInDialog: true,
      // The copy opens, as it does from a tab.
      onDuplicate: readOnly
        ? undefined
        : () => {
            const copy = duplicateDiagramPage(pageId);
            if (copy) open('canvas', copy);
          },
      move: readOnly ? undefined : canvasMove(pageId),
      onDelete: readOnly ? undefined : () => requestPageDelete('canvas', pageId, canvasLabel(pageId)),
      canDelete: canDeletePage('canvas', pageId),
    });
  };

  const openRowMenu = (kind: RowKind, pageId: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setRowMenu({ kind, pageId, x: e.clientX, y: e.clientY });
  };

  /** The guide columns for a row, lit along the active page's ancestry. */
  const guides = (chain: string[]) =>
    chain.map((ancestorId, depth) => (
      <span
        key={`${ancestorId}-${depth}`}
        className={`navigator-guide ${litPath.has(ancestorId) ? 'lit' : ''}`}
        style={{ width: INDENT_PX }}
        aria-hidden="true"
      />
    ));

  const proseRow = (pageId: string, depth: number) => {
    const page = pages[pageId];
    if (!page) return null;
    const m = page.mirror;
    const chain = ancestorsOf(pageId);
    const rootId = chain[0];
    const rootProvider = rootId !== undefined ? pages[rootId]?.mirror?.provider : undefined;
    // Depth 0 establishes the family's provider; deeper rows only show a glyph
    // when theirs differs, which is the anomaly worth noticing.
    const showGlyph = m !== undefined && (depth === 0 || m.provider !== rootProvider);
    const childCount = (familyIndex.childrenOf.get(pageId) ?? []).length;
    const isCollapsed = collapsedIds.has(pageId);

    return (
      <div
        key={pageId}
        className={`navigator-row ${lit.prose === pageId ? 'active' : ''}`}
        onContextMenu={(e) => openRowMenu('prose', pageId, e)}
      >
        {guides(chain)}
        {childCount > 0 ? (
          <button
            type="button"
            className={`navigator-twisty ${isCollapsed ? 'collapsed' : ''}`}
            style={{ width: INDENT_PX }}
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapsed(pageId);
            }}
            aria-expanded={!isCollapsed}
            title={
              isCollapsed
                ? `Show ${childCount} subpage${childCount === 1 ? '' : 's'}`
                : `Hide ${childCount} subpage${childCount === 1 ? '' : 's'}`
            }
          >
            <Icon icon={ChevronRight} size={12} />
          </button>
        ) : (
          <span className="navigator-twisty-spacer" style={{ width: INDENT_PX }} aria-hidden="true" />
        )}
        <button
          type="button"
          className="navigator-row-main"
          onClick={() => open('prose', pageId)}
          onKeyDown={(e) => renameKey(e, 'prose', pageId)}
          // Without this the name and the staleness badge run together into
          // "Concepts8d" for a screen reader.
          aria-label={m ? `${proseLabel(pageId)}, synced ${syncedShort(m.syncedAt)} ago` : proseLabel(pageId)}
        >
          {showGlyph && m && <ProviderIcon provider={m.provider} size={13} />}
          {/* A page's color, as its tab shows it: on a phone this list and the
              page bar are the only places it shows (DSK-261). */}
          {!m && page.color && (
            <span className="navigator-row-color" style={{ backgroundColor: page.color }} aria-hidden="true" />
          )}
          <span className="navigator-row-name">{proseLabel(pageId)}</span>
          {m && (
            <span
              className="navigator-row-synced"
              title={`Last synced ${syncedShort(m.syncedAt)} ago`}
              aria-hidden="true"
            >
              {syncedShort(m.syncedAt)}
            </span>
          )}
        </button>
        <DropdownMenu
          trigger={<Icon icon={MoreHorizontal} size={14} />}
          triggerTitle={`Actions for ${proseLabel(pageId)}`}
          triggerClassName="navigator-row-menu"
          sheetTitle={proseLabel(pageId)}
          entries={proseMenuEntries(pageId)}
        />
      </div>
    );
  };

  /** A row's drag handle; a view-only document gets none. */
  const dragHandle = (handleProps: ReorderHandleProps) =>
    readOnly ? (
      <span className="navigator-drag-handle navigator-drag-handle--none" aria-hidden="true" />
    ) : (
      <RowGrip className="navigator-drag-handle" size={13} {...handleProps} />
    );

  // The sheet's search: every page whose name matches, writing then diagrams.
  const q = query.trim().toLowerCase();
  const matches =
    asSheet && q
      ? [
          ...proseOrder.map((id) => ({ kind: 'prose' as const, id, label: proseLabel(id) })),
          ...visibleCanvasOrder.map((id) => ({ kind: 'canvas' as const, id, label: canvasLabel(id) })),
        ].filter((m) => m.label.toLowerCase().includes(q))
      : null;

  const addAndOpen = (kind: RowKind) => {
    setAdding(false);
    open(kind, addPage(kind));
  };

  /** F2 on a row renames that row's page, as on a tab, and not the open page (the window's F2). */
  const renameKey = (e: React.KeyboardEvent, kind: RowKind, pageId: string) => {
    if (e.key !== 'F2') return;
    e.preventDefault();
    e.stopPropagation();
    if (readOnly) return;
    if (kind === 'prose') {
      if (!pages[pageId]?.mirror) renameFrom(proseLabel(pageId), (name) => renamePage(pageId, name));
    } else renameFrom(canvasLabel(pageId), (name) => renameCanvasPage(pageId, name));
  };

  /** Back to the strip: the sidebar is turned off for this layout, and one over the page closes. */
  const showAsTabs = () => {
    setPanelVisible('navigator', false);
    useSessionStore.getState().setPagesOverlayOpen(false);
  };

  return (
    <div
      className={`navigator-panel${asSheet ? ' navigator-panel--sheet' : ''}`}
      aria-label={asSheet ? undefined : 'Pages'}
    >
      {!asSheet && (
        <div className="navigator-panel-head">
          <h2>Pages</h2>
          {!readOnly && (
            <DropdownMenu
              trigger={
                <>
                  <Icon icon={Plus} size={14} />
                  <span>Page</span>
                </>
              }
              triggerTitle="Add a page"
              triggerClassName="navigator-head-btn navigator-add-page"
              sheetTitle="Add a page"
              entries={addPageEntries()}
            />
          )}
          <button
            type="button"
            className="navigator-collapse-btn"
            onClick={showAsTabs}
            title="Show as tabs: the pages in the strip under the top bar"
            aria-label="Show as tabs"
          >
            <Icon icon={PanelTop} size={14} />
          </button>
          {docked && <PanelUnpinButton panelId="navigator" label="Pages" />}
        </div>
      )}

      {asSheet && (
        <label className="navigator-search">
          <Icon icon={Search} size={14} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Find a page"
            aria-label="Find a page"
            autoComplete="off"
          />
        </label>
      )}

      {matches ? (
        <div className="navigator-matches">
          <div className="navigator-section-head">
            <h3>{matches.length > 0 ? 'Matches' : 'No page matches'}</h3>
          </div>
          {matches.map((m) => (
            <div
              key={`${m.kind}-${m.id}`}
              className={`navigator-row ${(m.kind === 'prose' ? lit.prose : lit.canvas) === m.id ? 'active' : ''}`}
            >
              <button
                type="button"
                className="navigator-row-main"
                onClick={() => open(m.kind, m.id)}
                aria-label={`${m.label}, ${m.kind === 'prose' ? 'writing page' : 'diagram'}`}
              >
                <PageKindIcon kind={m.kind} />
                <span className="navigator-row-name">{m.label}</span>
              </button>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="navigator-section-head">
            <h3>Writing</h3>
            <div className="navigator-head-actions">
              {!readOnly && docProviders.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="navigator-head-btn"
                  disabled={refreshingAll}
                  title={`Refresh every ${providerLabel(hub, p)} page from its source`}
                  onClick={() => void handleRefreshAll(p)}
                >
                  <Icon icon={RefreshCw} size={13} />
                  {providerLabel(hub, p)}
                </button>
              ))}
              {familyIndex.parentOf.size > 0 && !readOnly && (
                <button
                  type="button"
                  className="navigator-head-btn"
                  title="Reorder pages to read depth-first, matching the subpage structure"
                  onClick={handleOrderToStructure}
                >
                  <Icon icon={ArrowDownWideNarrow} size={13} />
                  Match structure
                </button>
              )}
            </div>
          </div>

          <ReorderableList
            items={topLevel}
            getKey={(id) => id}
            onReorder={handleTopLevelReorder}
            listClassName="navigator-list"
            rowClassName="navigator-block"
            renderItem={(id, _index, handleProps) => (
              <div className="navigator-block-inner">
                {dragHandle(handleProps)}
                <div className="navigator-block-rows">
                  {proseRow(id, 0)}
                  {visibleDescendants(id).map(({ pageId, depth }) => proseRow(pageId, depth))}
                </div>
              </div>
            )}
          />

          <div className="navigator-section-head">
            <h3>Diagrams</h3>
          </div>
          <ReorderableList
            items={visibleCanvasOrder}
            getKey={(id) => id}
            onReorder={reorderDiagram}
            listClassName="navigator-list"
            rowClassName="navigator-block"
            renderItem={(id, _index, handleProps) => (
              <div className="navigator-block-inner">
                {dragHandle(handleProps)}
                <div
                  className={`navigator-row ${lit.canvas === id ? 'active' : ''}`}
                  onContextMenu={(e) => openRowMenu('canvas', id, e)}
                >
                  <span className="navigator-twisty-spacer" style={{ width: INDENT_PX }} aria-hidden="true" />
                  <button
                    type="button"
                    className="navigator-row-main"
                    onClick={() => open('canvas', id)}
                    onKeyDown={(e) => renameKey(e, 'canvas', id)}
                    aria-label={canvasLabel(id)}
                  >
                    <span className="navigator-row-name">{canvasLabel(id)}</span>
                  </button>
                  <DropdownMenu
                    trigger={<Icon icon={MoreHorizontal} size={14} />}
                    triggerTitle={`Actions for ${canvasLabel(id)}`}
                    triggerClassName="navigator-row-menu"
                    sheetTitle={canvasLabel(id)}
                    entries={canvasMenuEntries(id)}
                  />
                </div>
              </div>
            )}
          />
        </>
      )}

      {asSheet && !readOnly && (
        <div className="navigator-sheet-foot">
          {adding ? (
            <>
              <button type="button" className="navigator-add" onClick={() => addAndOpen('prose')}>
                <PageKindIcon kind="prose" size={16} />
                Writing page
              </button>
              <button type="button" className="navigator-add" onClick={() => addAndOpen('canvas')}>
                <PageKindIcon kind="canvas" size={16} />
                Diagram
              </button>
              <button type="button" className="navigator-add navigator-add--cancel" onClick={() => setAdding(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="navigator-add" onClick={() => setAdding(true)} aria-label="Add a page">
              <Icon icon={Plus} size={16} />
              Page
            </button>
          )}
        </div>
      )}

      {/* One controlled, trigger-less menu serves every right-click in the
          panel — the entries come from the same builders the kebabs use. */}
      {rowMenu && (
        <DropdownMenu
          open
          onOpenChange={(next) => {
            if (!next) setRowMenu(null);
          }}
          anchorPoint={{ x: rowMenu.x, y: rowMenu.y }}
          // On a phone a long-press opens this as a sheet, which needs a title.
          sheetTitle={rowMenu.kind === 'prose' ? proseLabel(rowMenu.pageId) : canvasLabel(rowMenu.pageId)}
          entries={
            rowMenu.kind === 'prose' ? proseMenuEntries(rowMenu.pageId) : canvasMenuEntries(rowMenu.pageId)
          }
        />
      )}

    </div>
  );
}
