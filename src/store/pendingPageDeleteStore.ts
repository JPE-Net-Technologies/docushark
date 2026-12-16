/**
 * Delete with Undo for pages (DSK-260).
 *
 * Deleting a page from its tab used to be immediate, with no confirmation and
 * no way back. Now the page leaves every list at once, a toast offers Undo for
 * ten seconds, and the page is deleted for real only when that toast ends.
 * Undo simply cancels.
 *
 * Nothing changes in the document, local or shared, until the delete is real.
 * A shared delete removes only the page's list entry, so restoring one would
 * depend on content the Y.Doc happens to keep and on the orphan repair; a
 * delete that hasn't happened needs no restoring. Collaborators see the page
 * until then. If the window closes inside the ten seconds the page is kept:
 * losing a deletion is safer than losing a page.
 *
 * The real delete also runs early, before anything reads the whole document:
 * an export, or another document replacing this one.
 */

import { useMemo } from 'react';
import { create } from 'zustand';
import { onAfterDocumentReload, onBeforeDocumentSwitch } from './autoSaveGuard';
import { useNotificationStore } from './notificationStore';
import { usePageStore } from './pageStore';
import { useRichTextPagesStore } from './richTextPagesStore';

/** A writing page (prose) or a diagram (canvas). */
export type PageDeleteKind = 'prose' | 'canvas';

/** How long Undo is offered. The toast's countdown pauses under the pointer. */
export const PAGE_UNDO_WINDOW_MS = 10_000;

interface PendingPageDelete {
  kind: PageDeleteKind;
  toastId: string;
  /** The page was the one shown; Undo shows it again. */
  wasActive: boolean;
}

interface PendingPageDeleteState {
  pending: Record<string, PendingPageDelete>;
}

export const usePendingPageDeletes = create<PendingPageDeleteState>(() => ({ pending: {} }));

interface PageListAccess {
  order: string[];
  activeId: string | null;
  exists: (id: string) => boolean;
  open: (id: string) => void;
  remove: (id: string) => void;
}

function pageList(kind: PageDeleteKind): PageListAccess {
  if (kind === 'prose') {
    const s = useRichTextPagesStore.getState();
    return {
      order: s.pageOrder,
      activeId: s.activePageId,
      exists: (id) => id in s.pages,
      open: s.setActivePage,
      remove: s.deletePage,
    };
  }
  const s = usePageStore.getState();
  return {
    order: s.pageOrder,
    activeId: s.activePageId,
    exists: (id) => id in s.pages,
    open: s.setActivePage,
    remove: s.deletePage,
  };
}

/** The pages of a kind still on show: the order without those waiting to be deleted. */
export function visiblePageIds(kind: PageDeleteKind): string[] {
  const { pending } = usePendingPageDeletes.getState();
  return pageList(kind).order.filter((id) => !(id in pending));
}

/** Whether a page can be deleted now: it's on show and isn't the last of its kind. */
export function canDeletePage(kind: PageDeleteKind, id: string): boolean {
  return canDeletePages(kind, [id]);
}

/**
 * Whether a page can be deleted now with `alsoIds` (its subpages, DSK-262):
 * it's on show, and at least one page of its kind would be left.
 */
export function canDeletePages(kind: PageDeleteKind, ids: readonly string[]): boolean {
  const visible = visiblePageIds(kind);
  const first = ids[0];
  if (first === undefined || !visible.includes(first)) return false;
  const going = new Set(ids);
  return visible.some((v) => !going.has(v));
}

/** Whether a page is waiting out its Undo. */
export function isPageDeletePending(id: string): boolean {
  return id in usePendingPageDeletes.getState().pending;
}

function take(id: string): PendingPageDelete | undefined {
  const entry = usePendingPageDeletes.getState().pending[id];
  if (!entry) return undefined;
  usePendingPageDeletes.setState((s) => {
    const rest = { ...s.pending };
    delete rest[id];
    return { pending: rest };
  });
  return entry;
}

function commit(id: string): void {
  const entry = take(id);
  if (!entry) return;
  const list = pageList(entry.kind);
  if (list.exists(id)) list.remove(id);
}

/** The pages one toast stands for: a page and the subpages deleted with it. */
function idsOfToast(toastId: string): string[] {
  return Object.entries(usePendingPageDeletes.getState().pending)
    .filter(([, entry]) => entry.toastId === toastId)
    .map(([id]) => id);
}

/** Commit when the toast leaves: its countdown ended, it was closed, or newer toasts pushed it out. */
function commitWhenToastEnds(toastId: string): void {
  const unsubscribe = useNotificationStore.subscribe((state) => {
    if (state.notifications.some((n) => n.id === toastId)) return;
    unsubscribe();
    for (const id of idsOfToast(toastId)) commit(id);
  });
}

/**
 * Delete a page with Undo, and with it `alsoIds`: the subpages under it
 * (DSK-262). One toast and one Undo stand for them all. Returns false,
 * changing nothing, when that would leave no page of its kind on show.
 * `label` is the page's name as the user sees it.
 */
export function requestPageDelete(kind: PageDeleteKind, id: string, label: string, alsoIds: readonly string[] = []): boolean {
  const visible = visiblePageIds(kind);
  const ids = [id, ...alsoIds.filter((other) => other !== id && visible.includes(other))];
  if (!canDeletePages(kind, ids)) return false;
  const going = new Set(ids);
  const list = pageList(kind);
  const activeGoing = list.activeId !== null && going.has(list.activeId);
  if (activeGoing && list.activeId !== null) {
    // Show the next page in order that stays (or the previous one) in its place.
    const at = visible.indexOf(list.activeId);
    const after = visible.slice(at + 1).find((v) => !going.has(v));
    const before = visible.slice(0, Math.max(0, at)).reverse().find((v) => !going.has(v));
    const neighbour = after ?? before;
    if (neighbour) list.open(neighbour);
  }
  const subpages = ids.length - 1;
  const toastId = useNotificationStore.getState().notify({
    message:
      subpages > 0
        ? `“${label}” and ${subpages} subpage${subpages === 1 ? '' : 's'} deleted`
        : `“${label}” deleted`,
    severity: 'info',
    actionLabel: 'Undo',
    onAction: () => undoPageDelete(id),
    duration: PAGE_UNDO_WINDOW_MS,
  });
  const activeId = list.activeId;
  usePendingPageDeletes.setState((s) => {
    const pending = { ...s.pending };
    for (const pageId of ids) pending[pageId] = { kind, toastId, wasActive: activeGoing && pageId === activeId };
    return { pending };
  });
  commitWhenToastEnds(toastId);
  return true;
}

/**
 * Undo a page deletion that hasn't happened yet: the page and any subpages
 * deleted with it return, and the one that was shown is shown again.
 */
export function undoPageDelete(id: string): void {
  const toastId = usePendingPageDeletes.getState().pending[id]?.toastId;
  if (toastId === undefined) return;
  for (const pageId of idsOfToast(toastId)) {
    const entry = take(pageId);
    if (!entry) continue;
    const list = pageList(entry.kind);
    if (entry.wasActive && list.exists(pageId)) list.open(pageId);
  }
}

/** Delete every page waiting out its Undo now, and close their toasts. */
export function flushPendingPageDeletes(): void {
  for (const [id, entry] of Object.entries(usePendingPageDeletes.getState().pending)) {
    commit(id);
    useNotificationStore.getState().dismiss(entry.toastId);
  }
}

// A page deleted just before another document opens is deleted in its own.
onBeforeDocumentSwitch(flushPendingPageDeletes);

/**
 * After the open document reloads in place, the page it shows may be one
 * waiting to be deleted: the fresh copy still has it. Its neighbour is shown
 * instead, as when the deletion was asked for, and Undo shows it again.
 */
function showNeighbourOfPendingActive(): void {
  const { pending } = usePendingPageDeletes.getState();
  for (const kind of ['canvas', 'prose'] as const) {
    const list = pageList(kind);
    const active = list.activeId;
    if (active === null || !(active in pending)) continue;
    const at = list.order.indexOf(active);
    const onShow = (id: string) => !(id in pending);
    const after = list.order.slice(at + 1).find(onShow);
    const before = list.order.slice(0, Math.max(0, at)).reverse().find(onShow);
    const neighbour = after ?? before;
    if (neighbour) list.open(neighbour);
  }
}

onAfterDocumentReload(showNeighbourOfPendingActive);

/** The ids of pages waiting to be deleted, for lists to leave out. */
export function usePendingDeleteIds(): ReadonlySet<string> {
  const pending = usePendingPageDeletes((s) => s.pending);
  return useMemo(() => new Set(Object.keys(pending)), [pending]);
}
