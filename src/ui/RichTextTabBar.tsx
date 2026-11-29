/**
 * RichTextTabBar — the writing pages' tabs, above the text.
 *
 * - A tab shows the page's chosen name, else its first heading, else "Page N"
 *   (DSK-260); the hover card gives the full name, size and place in the PDF.
 * - Click opens a page; double-click or F2 renames it inline.
 * - Each page's menu opens from the ⋯ on its tab, a right-click, press and
 *   hold on touch, or Shift+F10: rename, color, add a subpage, the group
 *   actions, delete (with Undo), and a mirrored page's source actions.
 * - A page and the subpages that follow it show as a group (DSK-262): a chip
 *   with the page's name, a count and its colour, then the group's tabs with a
 *   line under them. Clicking the chip folds the group; the open page's tab
 *   stays in view while folded. A Notion family is a group too.
 * - Drag to reorder. The chip, or a group's first tab, drags the whole group;
 *   another tab drags itself and the subpages that follow it. Dropping on a
 *   tab's left or right half lands before or after it, joining that tab's
 *   group where it can (see `pageGroups.ts`).
 * - "+ Page" adds a page.
 */

import { Fragment, useState, useCallback, useMemo, useRef, useEffect, type ReactNode } from 'react';
import { ChevronDown, FileText, MoreHorizontal } from 'lucide-react';
import { Icon } from './icons';
import { PageTabStrip, type PageTabStripItem } from './components/PageTabStrip';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { addPage } from './pages/addPage';
import { useActiveDocReadOnly } from '../store/documentRegistry';
import { canDeletePages, requestPageDelete, usePendingDeleteIds } from '../store/pendingPageDeleteStore';
import { useIntegrationHubStore, providerLabel } from '../store/integrationHubStore';
import { OPEN_MIRROR_PICKER, type OpenMirrorPickerDetail } from '../services/integrationActions';
import { MirrorResourcePicker } from './integrations/MirrorResourcePicker';
import { IngestSubpagesDialog } from './integrations/IngestSubpagesDialog';
import { ProviderIcon } from './integrations/ProviderIcon';
import { buildPageFamilyIndex } from '../services/pageFamilies';
import type { IntegrationProvider } from '../api/webClient';
import { useBreakpoint } from './layout/useBreakpoint';
import { useMobileAdaptation } from './layout/useMobileAdaptation';
import { pageLabel } from './pages/pageLabel';
import { factsLine, pageFacts } from './pages/pageFacts';
import { mirrorPageMenuEntries, PageMenu, pageMenuEntries, type PageMenuAnchor } from './pages/PageMenu';
import { usePageHoverCard } from './pages/PageHoverCard';
import { useLongPress } from './pages/useLongPress';
import { useProsePageHeadings } from './pages/useProsePageHeadings';
import { isMenuKey, menuAnchorBelow, menuAnchorFor } from './pages/menuAnchor';
import { applyStripDrop, groupChipColors, proseGroupMenu, resolveStripDrop, stripRuns, type StripRun } from './pages/pageGroups';
import './RichTextTabBar.css';

interface RichTextTabBarProps {
  /** Optional content rendered flush-right in the tab row (e.g. an overflow menu). */
  trailing?: ReactNode;
  /**
   * The page bar is showing in place of the tab row (DSK-261). The row isn't
   * drawn, but the Notion dialogs it hosts, and their command listener, stay
   * mounted, so "New page from Notion…" still works on a phone.
   */
  stripHidden?: boolean;
}

/** Kind glyph distinguishing a prose page from a canvas (diagram) page. */
const proseKindIcon = <Icon icon={FileText} size={13} className="page-tab-kind-icon" />;

/** Where a dragged tab would land: before or after the tab under the pointer. */
interface DropTarget {
  id: string;
  side: 'before' | 'after';
}

/** The drop target id of the row's empty end. */
const END_DROP = 'end:';

/** Which half of an element the pointer is over. */
function sideOf(e: React.DragEvent): 'before' | 'after' {
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientX < r.left + r.width / 2 ? 'before' : 'after';
}

export function RichTextTabBar({ trailing, stripHidden = false }: RichTextTabBarProps = {}) {
  const { pages, pageOrder, activePageId, setActivePage, renamePage, setPageColor } = useRichTextPagesStore();
  const readOnly = useActiveDocReadOnly();
  const hidden = usePendingDeleteIds();
  const headings = useProsePageHeadings();
  const { isTouch } = useBreakpoint();
  const { mobileActive } = useMobileAdaptation();

  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [menu, setMenu] = useState<PageMenuAnchor | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  // Folded groups, by their first page. A view choice for this window only.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set<string>());
  // JP-415: the resource browser for "New page from …", opened by event.
  const [pickerProvider, setPickerProvider] = useState<IntegrationProvider | null>(null);
  // JP-475: the ingest dialog mirrors new subpages.
  const [ingestPageId, setIngestPageId] = useState<string | null>(null);
  const hub = useIntegrationHubStore((s) => s.hub);

  // The pages on show. One waiting out a delete's Undo is gone from here.
  const visibleOrder = useMemo(() => pageOrder.filter((id) => !hidden.has(id)), [pageOrder, hidden]);
  const familyIndex = useMemo(() => buildPageFamilyIndex(pages, visibleOrder), [pages, visibleOrder]);
  const runs = useMemo(
    () => stripRuns(familyIndex, visibleOrder.filter((id) => pages[id] !== undefined)),
    [familyIndex, visibleOrder, pages],
  );
  const labelOf = useCallback(
    (pageId: string) => pageLabel('prose', pages[pageId]?.name ?? '', headings[pageId]),
    [pages, headings],
  );

  const editInputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const card = usePageHoverCard((pageId) =>
    pages[pageId] ? { title: labelOf(pageId), facts: pageFacts('prose', pageId) } : null,
  );
  const openMenu = useCallback(
    (anchor: PageMenuAnchor) => {
      if (readOnly) return;
      card.hide();
      setMenu(anchor);
    },
    [readOnly, card],
  );
  const longPress = useLongPress((point, target) => {
    const pageId = target.dataset['pageId'];
    if (pageId) openMenu({ pageId, ...point });
  });

  // A page gone from under its open menu (deleted elsewhere) closes the menu.
  useEffect(() => {
    if (menu && !pages[menu.pageId]) setMenu(null);
  }, [menu, pages]);

  // Focus the field when renaming starts, and the tab again when it ends by key.
  useEffect(() => {
    if (editingPageId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    } else if (!editingPageId && returnFocusRef.current) {
      returnFocusRef.current.focus();
      returnFocusRef.current = null;
    }
  }, [editingPageId]);

  const handleTabClick = useCallback((pageId: string) => {
    if (editingPageId) return; // Don't switch while editing
    setActivePage(pageId);
  }, [setActivePage, editingPageId]);

  // Mirror pages don't rename locally: the name follows the source title on
  // refresh (JP-415).
  const startRename = useCallback((pageId: string) => {
    const page = pages[pageId];
    if (readOnly || !page || page.mirror) return;
    setEditingPageId(pageId);
    setEditingName(labelOf(pageId));
  }, [pages, readOnly, labelOf]);

  const commitRename = useCallback(() => {
    const value = editingName.trim();
    // Unchanged text leaves a default name as it is, so the page keeps
    // following its heading.
    if (editingPageId && value && value !== labelOf(editingPageId)) renamePage(editingPageId, value);
    setEditingPageId(null);
    setEditingName('');
  }, [editingPageId, editingName, labelOf, renamePage]);

  const handleEditKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    // Back to the tab once the field has gone, so the keys carry on from there.
    returnFocusRef.current = e.currentTarget.closest<HTMLElement>('[role="tab"]');
    if (e.key === 'Enter') {
      commitRename();
    } else {
      setEditingPageId(null);
      setEditingName('');
    }
  }, [commitRename]);

  // Handle add new page. Allowed offline (JP-335): a page created while the
  // shared doc is offline is marked pending-sync — editable immediately (its
  // fresh id means its fragment can't collide with anything), spared from the
  // reconnect page-list prune, and handed to the relay by the reconnect handoff
  // (useCollaborationSync).
  const handleAddPage = useCallback(() => {
    setActivePage(addPage('prose'));
  }, [setActivePage]);

  // Warm the integration hub as soon as the tab bar exists, so integration
  // entry points are ready for the first click rather than the second
  // (prefetch, not await: a network round-trip must never sit in front of
  // adding a page; the store coalesces calls and caches with a TTL).
  useEffect(() => {
    void useIntegrationHubStore.getState().ensureLoaded();
  }, []);

  // A command can be run from the palette, where this component is not in
  // scope, so integration actions ask for the picker by event rather than
  // calling into it — the same bridge the PDF and version-history commands use.
  useEffect(() => {
    const open = (e: Event) => {
      const providerId = (e as CustomEvent<OpenMirrorPickerDetail>).detail?.provider;
      const match = hub?.providers.find((p) => p.id === providerId);
      if (match) setPickerProvider(match);
    };
    window.addEventListener(OPEN_MIRROR_PICKER, open);
    return () => window.removeEventListener(OPEN_MIRROR_PICKER, open);
  }, [hub]);

  const toggleFold = useCallback((rootId: string) => {
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  // Drag handlers. Drops resolve through `resolveStripDrop`, which knows the
  // groups; this only tracks what is dragged and where it would land.
  const handleDragStart = useCallback((e: React.DragEvent, pageId: string) => {
    setMenu(null);
    card.hide();
    setDraggedId(pageId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', pageId);
  }, [card]);

  const handleDragOver = useCallback((e: React.DragEvent, pageId: string, side?: 'before' | 'after') => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const next: DropTarget = { id: pageId, side: side ?? sideOf(e) };
    setDropTarget((cur) => (cur && cur.id === next.id && cur.side === next.side ? cur : next));
  }, []);

  const clearDrag = useCallback(() => {
    setDraggedId(null);
    setDropTarget(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent, pageId: string, side?: 'before' | 'after') => {
    e.preventDefault();
    if (draggedId !== null) {
      const drop = resolveStripDrop(pages, familyIndex, visibleOrder, draggedId, pageId, side ?? sideOf(e));
      if (drop) applyStripDrop(drop);
    }
    clearDrag();
  }, [draggedId, pages, familyIndex, visibleOrder, clearDrag]);

  // The empty end of the row: a page dropped there goes last, at top level.
  const handleEndDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (draggedId !== null) {
      const drop = resolveStripDrop(pages, familyIndex, visibleOrder, draggedId, null, 'after');
      if (drop) applyStripDrop(drop);
    }
    clearDrag();
  }, [draggedId, pages, familyIndex, visibleOrder, clearDrag]);

  /** Tab glyph for a mirror page: the provider's brand mark (JP-415) — the
   *  "nice Notion icon" that says at a glance the page is mirrored. */
  const mirrorGlyph = (provider: string): ReactNode => (
    <ProviderIcon provider={provider} size={13} className="page-tab-kind-icon" />
  );

  const stripItem = (pageId: string): PageTabStripItem => {
    const page = pages[pageId];
    const item: PageTabStripItem = {
      id: pageId,
      label: labelOf(pageId),
      icon: page?.mirror ? mirrorGlyph(page.mirror.provider) : proseKindIcon,
    };
    if (page?.color) item.color = page.color;
    return item;
  };
  // One strip item per run: a group's item holds its other pages as children,
  // which the strip's All pages list shows indented.
  const runById = new Map<string, StripRun>();
  const items: PageTabStripItem[] = runs.map((run) => {
    if (run.kind === 'page') {
      runById.set(run.id, run);
      return stripItem(run.id);
    }
    runById.set(run.rootId, run);
    return { ...stripItem(run.rootId), children: run.ids.slice(1).map(stripItem) };
  });

  const menuPage = menu ? pages[menu.pageId] : undefined;
  const menuPageId = menuPage && menu ? menu.pageId : null;
  const menuFacts = menuPageId ? factsLine(pageFacts('prose', menuPageId)) : undefined;
  const menuGroup = menuPageId
    ? proseGroupMenu(pages, familyIndex, visibleOrder, menuPageId, labelOf, readOnly, setActivePage)
    : null;
  const menuEntries =
    menuPage && menuPageId && menuGroup
      ? pageMenuEntries({
          heading: isTouch && !mobileActive ? menuFacts : undefined,
          onRename: menuPage.mirror ? undefined : () => startRename(menuPageId),
          color: menuPage.mirror ? undefined : { current: menuPage.color, onPick: (color) => setPageColor(menuPageId, color) },
          onAddSubpage: menuGroup.onAddSubpage,
          group: menuGroup.group,
          mirror: menuPage.mirror
            ? mirrorPageMenuEntries(menuPageId, menuPage.mirror, () => setIngestPageId(menuPageId))
            : undefined,
          onDelete: () => requestPageDelete('prose', menuPageId, labelOf(menuPageId), menuGroup.deleteIds.slice(1)),
          canDelete: canDeletePages('prose', menuGroup.deleteIds),
          subpageCount: menuGroup.deleteIds.length - 1,
        })
      : [];

  /** One page's tab. In a group, `groupColor` draws the group's line under it, and `groupRootId` is the group's first page. */
  const renderPageTab = (pageId: string, tabIndex: 0 | -1, groupColor?: string, groupRootId?: string): ReactNode => {
    const page = pages[pageId];
    if (!page) return null;
    const label = labelOf(pageId);
    const isActive = pageId === activePageId;
    const isEditing = pageId === editingPageId;
    // A group's first page drags the whole group (its block), so its tabs all look dragged.
    const isDragging = draggedId !== null && (draggedId === pageId || draggedId === groupRootId);
    const dropSide = dropTarget?.id === pageId && draggedId !== null && !isDragging ? dropTarget.side : null;
    const hover = card.bind(pageId);

    return (
      <div
        key={pageId}
        data-page-id={pageId}
        // The strip is a tablist; its tabs say so, and which is shown (DSK-194).
        role="tab"
        // The tab's name is what it shows, not the buttons inside it too.
        aria-label={label}
        aria-selected={isActive}
        aria-haspopup="menu"
        tabIndex={tabIndex}
        className={[
          'rich-text-tab',
          isActive ? 'active' : '',
          isDragging ? 'dragging' : '',
          dropSide ? `drop-${dropSide}` : '',
          groupColor ? 'in-group' : '',
        ].filter(Boolean).join(' ')}
        style={{
          '--tab-color': page.color || 'transparent',
          ...(groupColor ? { '--group-color': groupColor } : {}),
        } as React.CSSProperties}
        onClick={() => handleTabClick(pageId)}
        onDoubleClick={() => startRename(pageId)}
        onContextMenu={(e) => {
          if (readOnly) return;
          e.preventDefault();
          openMenu(menuAnchorFor(e, pageId));
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'F2') {
            e.preventDefault();
            startRename(pageId);
          } else if (isMenuKey(e) && !readOnly) {
            // Opened here rather than left to the browser, which raises
            // no contextmenu for these keys on a Mac; preventDefault
            // stops a second one where it would.
            e.preventDefault();
            openMenu(menuAnchorBelow(e.currentTarget, pageId));
          }
        }}
        onPointerEnter={hover.onPointerEnter}
        onPointerLeave={hover.onPointerLeave}
        onPointerDown={(e) => {
          hover.onPointerDown();
          longPress.onPointerDown(e);
        }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onClickCapture={longPress.onClickCapture}
        draggable={!isEditing && !readOnly}
        onDragStart={(e) => handleDragStart(e, pageId)}
        onDragOver={(e) => handleDragOver(e, pageId)}
        onDragLeave={() => setDropTarget((cur) => (cur?.id === pageId ? null : cur))}
        onDrop={(e) => handleDrop(e, pageId)}
        onDragEnd={clearDrag}
      >
        {page.mirror ? (
          <span
            className="rich-text-tab-mirror-glyph"
            title={`Mirrored from ${providerLabel(hub, page.mirror.provider)}`}
          >
            {mirrorGlyph(page.mirror.provider)}
          </span>
        ) : page.color ? (
          <span className="rich-text-tab-color" />
        ) : (
          proseKindIcon
        )}
        {isEditing ? (
          <input
            ref={editInputRef}
            type="text"
            className="rich-text-tab-edit-input"
            value={editingName}
            aria-label="Page name"
            onChange={(e) => setEditingName(e.target.value)}
            onBlur={commitRename}
            onKeyDown={handleEditKeyDown}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className="rich-text-tab-name">{label}</span>
        )}
        {!isEditing && !readOnly && (
          <span
            role="button"
            tabIndex={-1}
            className="page-tab-menu-btn"
            aria-label={`${label}: page menu`}
            aria-expanded={menu?.pageId === pageId}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              openMenu({ pageId, x: r.left, y: r.bottom + 4 });
            }}
          >
            <Icon icon={MoreHorizontal} size={14} />
          </span>
        )}
      </div>
    );
  };

  /** A group: its chip, then its tabs (or only the open page's, while folded). */
  const renderGroup = (run: Extract<StripRun, { kind: 'group' }>, holdsStop: boolean): ReactNode => {
    const rootId = run.rootId;
    const root = pages[rootId];
    if (!root) return null;
    const { background, text } = groupChipColors(root.color);
    const isFolded = folded.has(rootId);
    const activeInGroup = activePageId !== null && run.ids.includes(activePageId) ? activePageId : null;
    const shown = isFolded ? (activeInGroup ? [activeInGroup] : []) : run.ids;
    // The row's one tab stop, when it falls in this group: the open page's tab, else the first shown.
    const stopId = holdsStop ? (activeInGroup && shown.includes(activeInGroup) ? activeInGroup : shown[0]) : undefined;
    const label = labelOf(rootId);
    const count = run.ids.length;
    const chipKey = `chip:${rootId}`;
    const dropBefore = dropTarget?.id === chipKey && draggedId !== null && draggedId !== rootId;

    return (
      <Fragment key={rootId}>
        <button
          type="button"
          className={`page-group-chip ${dropBefore ? 'drop-before' : ''}`.trim()}
          data-group-chip={rootId}
          style={{ background, color: text }}
          aria-expanded={!isFolded}
          aria-label={`${label}: group of ${count} pages, ${isFolded ? 'folded' : 'open'}`}
          title={isFolded ? `Show the ${count} pages in “${label}”` : `Fold “${label}”`}
          tabIndex={holdsStop && shown.length === 0 ? 0 : -1}
          onClick={() => toggleFold(rootId)}
          draggable={!readOnly}
          onDragStart={(e) => handleDragStart(e, rootId)}
          onDragOver={(e) => handleDragOver(e, chipKey, 'before')}
          onDragLeave={() => setDropTarget((cur) => (cur?.id === chipKey ? null : cur))}
          onDrop={(e) => handleDrop(e, rootId, 'before')}
          onDragEnd={clearDrag}
        >
          <Icon icon={ChevronDown} size={12} className="page-group-chip-twist" />
          <span className="page-group-chip-name">{label}</span>
          <span className="page-group-chip-count">{count}</span>
        </button>
        {shown.map((id) => renderPageTab(id, id === stopId ? 0 : -1, background, rootId))}
      </Fragment>
    );
  };

  return (
    <>
      {!stripHidden && (
      <PageTabStrip
        className="rich-text-tab-bar"
        ariaLabel="Writing pages"
        items={items}
        activeId={activePageId}
        onSelect={handleTabClick}
        trailing={trailing}
        renderTab={(item, index, tab) => {
          const run = runById.get(item.id);
          if (!run) return null;
          const rendered = run.kind === 'group' ? renderGroup(run, tab.tabIndex === 0) : renderPageTab(item.id, tab.tabIndex);
          if (index !== items.length - 1 || readOnly) return rendered;
          return (
            <Fragment key={`${item.id}-end`}>
              {rendered}
              <span
                className={`rich-text-tab-end-drop ${dropTarget?.id === END_DROP && draggedId !== null ? 'drop-before' : ''}`.trim()}
                aria-hidden="true"
                onDragOver={(e) => handleDragOver(e, END_DROP, 'before')}
                onDragLeave={() => setDropTarget((cur) => (cur?.id === END_DROP ? null : cur))}
                onDrop={handleEndDrop}
              />
            </Fragment>
          );
        }}
        onAdd={handleAddPage}
        addLabel="Page"
        addTitle="Add a writing page"
      />
      )}

      <PageMenu
        anchor={menuPageId ? menu : null}
        entries={menuEntries}
        title={menuPageId ? labelOf(menuPageId) : ''}
        subtitle={menuFacts}
        onClose={() => setMenu(null)}
      />
      {card.element}

      {/* Resource browser (JP-415). */}
      {pickerProvider && (
        <MirrorResourcePicker provider={pickerProvider} onClose={() => setPickerProvider(null)} />
      )}

      {/* Subpage ingestion (JP-475). */}
      {ingestPageId && (
        <IngestSubpagesDialog pageId={ingestPageId} onClose={() => setIngestPageId(null)} />
      )}
    </>
  );
}
