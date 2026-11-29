/**
 * Page groups (DSK-262): subpages for writing pages, shown as groups.
 *
 * A writing page can take subpages. The tab strip shows a page and the
 * subpages that follow it as a group, the way browsers group tabs; the
 * Navigator and the phone's Pages sheet show the whole tree. These are the
 * rules every surface shares, so they can't drift apart:
 *
 * - Groups made here are one level deep: only a top-level page takes
 *   subpages, and a page that has subpages doesn't join another group. Deeper
 *   trees come only from Notion, and show in full in the Navigator.
 * - A Notion page's family follows its source: it never joins or leaves a
 *   group here (dragging one just moves it), and takes no subpages made here
 *   (its menu's "Add subpages…" brings in its source's).
 * - A family stays together in the order, which is the order the PDF prints
 *   in: a subpage goes at the end of its group, and one that leaves its group
 *   goes right after it.
 * - Deleting a page deletes its subpages with it (one Undo brings them all
 *   back).
 *
 * Everything that writes a parent checks {@link SUBPAGES_WRITABLE}.
 */

import {
  buildPageFamilyIndex,
  descendantEntries,
  familyBlock,
  isFamilyRoot,
  isSelfOrDescendant,
  type FamilyPage,
  type PageFamilyIndex,
} from '../../services/pageFamilies';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { addPage } from './addPage';
import type { PageGroupOptions } from './PageMenu';
import { contrastRatio } from '../../utils/color';

/**
 * Whether this build writes a page's parent. Builds since DSK-260 keep the
 * field; that release reached production on 2026-11-28, so writing it is safe
 * (DSK-235, readers before writers). Kept as a switch to turn writing off.
 */
export const SUBPAGES_WRITABLE = true;

/** One stretch of the tab strip: a lone page, or a group (a page and the subpages that follow it). */
export type StripRun = { kind: 'page'; id: string } | { kind: 'group'; rootId: string; ids: string[] };

/**
 * Split the order into the strip's runs. A page whose subpages follow it
 * forms a group of them all, however deep (the strip shows one level). A
 * subpage an older build moved away from its family shows as a lone page
 * where it is, since the strip is the print order.
 */
export function stripRuns(index: PageFamilyIndex, order: readonly string[]): StripRun[] {
  const runs: StripRun[] = [];
  const list = [...order];
  for (let i = 0; i < list.length; ) {
    const id = list[i]!;
    if (index.childrenOf.has(id)) {
      const block = familyBlock(index, list, id);
      if (block.length > 1) {
        runs.push({ kind: 'group', rootId: id, ids: block });
        i += block.length;
        continue;
      }
    }
    runs.push({ kind: 'page', id });
    i += 1;
  }
  return runs;
}

/** Whether `parentId` can take subpages: a top-level page in the document, not a Notion page. */
export function canTakeSubpages(pages: Record<string, FamilyPage>, index: PageFamilyIndex, parentId: string): boolean {
  const parent = pages[parentId];
  return SUBPAGES_WRITABLE && parent !== undefined && parent.mirror === undefined && isFamilyRoot(index, parentId);
}

/** Whether `pageId` can become a subpage of `parentId`. */
export function canJoinGroup(
  pages: Record<string, FamilyPage>,
  index: PageFamilyIndex,
  pageId: string,
  parentId: string,
): boolean {
  const page = pages[pageId];
  return (
    page !== undefined &&
    page.mirror === undefined &&
    !index.childrenOf.has(pageId) &&
    pageId !== parentId &&
    !isSelfOrDescendant(index, parentId, pageId) &&
    canTakeSubpages(pages, index, parentId)
  );
}

/** Whether `pageId` is a subpage that can leave its group (one made here, not a Notion page). */
export function canLeaveGroup(pages: Record<string, FamilyPage>, pageId: string): boolean {
  const page = pages[pageId];
  return SUBPAGES_WRITABLE && page !== undefined && page.mirror === undefined && page.parentId !== undefined;
}

/** The pages deleting `pageId` deletes: it, then every subpage under it. */
export function familyDeleteIds(index: PageFamilyIndex, pageId: string): string[] {
  return [pageId, ...descendantEntries(index, pageId).map((e) => e.pageId)];
}

/** Where a drop on the strip puts pages. */
export interface StripDrop {
  /** The pages that move, in order: the dragged page and the subpages that follow it. */
  ids: string[];
  /** The page they land before, or null for the end. */
  beforeId: string | null;
  /** The parent the dragged page gets: a page id, null for top level, undefined to leave it. */
  parentId: string | null | undefined;
}

/** The first page at or after `from` in `order` that isn't moving, or null. */
function firstOutside(order: readonly string[], from: number, moving: ReadonlySet<string>): string | null {
  for (let i = from; i < order.length; i++) {
    const id = order[i]!;
    if (!moving.has(id)) return id;
  }
  return null;
}

/**
 * Where a page dragged onto the strip lands. `targetId` is the tab it was
 * dropped on (null for the empty end of the strip) and `side` the half of
 * that tab. Dropping on a group's chip counts as before its first tab.
 *
 * - A group's first page drags the whole group; any other page drags the
 *   subpages that follow it.
 * - Landing inside a group makes the page one of its subpages when it can be;
 *   otherwise it lands after the group.
 * - Landing between groups or lone pages makes it top level.
 *
 * Returns null when the drop changes nothing (a page dropped on itself).
 */
export function resolveStripDrop(
  pages: Record<string, FamilyPage>,
  index: PageFamilyIndex,
  order: readonly string[],
  draggedId: string,
  targetId: string | null,
  side: 'before' | 'after',
): StripDrop | null {
  const list = [...order];
  const ids = familyBlock(index, list, draggedId);
  if (ids.length === 0) return null;
  const moving = new Set(ids);
  if (targetId !== null && moving.has(targetId)) return null;

  const runs = stripRuns(index, list);
  const run = targetId === null ? undefined : runs.find((r) => (r.kind === 'page' ? r.id === targetId : r.ids.includes(targetId)));

  /** Top level, landing before `beforeId`. */
  const topLevel = (beforeId: string | null): StripDrop => ({
    ids,
    beforeId,
    parentId: pages[draggedId]?.parentId !== undefined && canLeaveGroup(pages, draggedId) ? null : undefined,
  });

  if (targetId === null || run === undefined) return topLevel(null);
  const at = list.indexOf(targetId);
  if (run.kind === 'page') {
    return topLevel(side === 'before' ? targetId : firstOutside(list, at + 1, moving));
  }

  // Inside a group: before its first page is outside it, anywhere else is in it.
  if (targetId === run.rootId && side === 'before') return topLevel(targetId);
  const beforeId = side === 'before' ? targetId : firstOutside(list, at + 1, moving);
  const parentId = run.rootId;
  if (index.parentOf.get(draggedId) === parentId) return { ids, beforeId, parentId: undefined };
  if (canJoinGroup(pages, index, draggedId, parentId)) return { ids, beforeId, parentId };
  // It can't join this group, so it lands just after it.
  const end = list.indexOf(run.ids[run.ids.length - 1]!);
  return topLevel(firstOutside(list, end + 1, moving));
}

/** Carry out a strip drop. `beforeId` is a page on show, so it's in the whole order too. */
export function applyStripDrop(drop: StripDrop): void {
  const s = useRichTextPagesStore.getState();
  const remaining = s.pageOrder.filter((id) => !drop.ids.includes(id));
  const at = drop.beforeId === null ? remaining.length : remaining.indexOf(drop.beforeId);
  s.movePages(drop.ids, at < 0 ? remaining.length : at);
  const first = drop.ids[0];
  if (first !== undefined && drop.parentId !== undefined) s.setPageParent(first, drop.parentId ?? undefined);
}

/** The index of the pages on show (`order`), with the store's pages. */
function currentIndex(order: readonly string[]): PageFamilyIndex {
  return buildPageFamilyIndex(useRichTextPagesStore.getState().pages, [...order]);
}

/** Where a new last subpage of `parentId` goes, in the whole order. */
function endOfGroup(index: PageFamilyIndex, wholeOrder: readonly string[], parentId: string, without: ReadonlySet<string>): number {
  const remaining = wholeOrder.filter((id) => !without.has(id));
  const start = remaining.indexOf(parentId);
  if (start < 0) return remaining.length;
  return start + familyBlock(index, remaining, parentId).length;
}

/**
 * Add a writing page as the last subpage of `parentId` and return its id
 * (without opening it), or null when that page can't take subpages.
 * `order` is the pages on show.
 */
export function addSubpage(parentId: string, order: readonly string[]): string | null {
  const s = useRichTextPagesStore.getState();
  const index = currentIndex(order);
  if (!canTakeSubpages(s.pages, index, parentId)) return null;
  return addPage('prose', { index: endOfGroup(index, s.pageOrder, parentId, new Set()), parentId });
}

/** Make `pageId` the last subpage of `parentId`. Returns false when it can't be. */
export function moveIntoGroup(pageId: string, parentId: string, order: readonly string[]): boolean {
  const s = useRichTextPagesStore.getState();
  const index = currentIndex(order);
  if (!canJoinGroup(s.pages, index, pageId, parentId)) return false;
  const block = familyBlock(index, [...order], pageId);
  s.movePages(block, endOfGroup(index, s.pageOrder, parentId, new Set(block)));
  s.setPageParent(pageId, parentId);
  return true;
}

/** Make a subpage top level again, right after the group it leaves. Returns false when it can't. */
export function moveOutOfGroup(pageId: string, order: readonly string[]): boolean {
  const s = useRichTextPagesStore.getState();
  if (!canLeaveGroup(s.pages, pageId)) return false;
  const index = currentIndex(order);
  const run = stripRuns(index, order).find((r) => r.kind === 'group' && r.ids.includes(pageId));
  const block = familyBlock(index, [...order], pageId);
  if (run && run.kind === 'group') {
    const moving = new Set(block);
    const remaining = s.pageOrder.filter((id) => !moving.has(id));
    const lastOfGroup = [...run.ids].reverse().find((id) => !moving.has(id));
    const at = lastOfGroup === undefined ? remaining.length : remaining.indexOf(lastOfGroup) + 1;
    s.movePages(block, at);
  }
  s.setPageParent(pageId, undefined);
  return true;
}

/** The pages `pageId` could become a subpage of, in order. */
export function parentCandidates(pages: Record<string, FamilyPage>, index: PageFamilyIndex, order: readonly string[], pageId: string): string[] {
  return order.filter((id) => id !== pageId && index.parentOf.get(pageId) !== id && canJoinGroup(pages, index, pageId, id));
}

/** A writing page's group actions and what its Delete takes, for its menu (DSK-262). */
export interface ProseGroupMenu {
  onAddSubpage?: (() => void) | undefined;
  group?: PageGroupOptions | undefined;
  /** The page and every subpage under it: what Delete deletes. */
  deleteIds: string[];
}

/**
 * The group part of a writing page's menu, the same in the strip, the
 * Navigator and the Pages sheet. `order` is the pages on show; `onAdded`
 * opens a subpage just added.
 */
export function proseGroupMenu(
  pages: Record<string, FamilyPage>,
  index: PageFamilyIndex,
  order: readonly string[],
  pageId: string,
  labelOf: (pageId: string) => string,
  readOnly: boolean,
  onAdded: (pageId: string) => void,
): ProseGroupMenu {
  const deleteIds = familyDeleteIds(index, pageId);
  if (readOnly) return { deleteIds };
  const onAddSubpage = canTakeSubpages(pages, index, pageId)
    ? () => {
        const added = addSubpage(pageId, order);
        if (added) onAdded(added);
      }
    : undefined;
  const candidates = parentCandidates(pages, index, order, pageId).map((id) => ({ id, label: labelOf(id) }));
  const parentId = index.parentOf.get(pageId);
  const leave =
    parentId !== undefined && canLeaveGroup(pages, pageId)
      ? { parentLabel: labelOf(parentId), onLeave: () => void moveOutOfGroup(pageId, order) }
      : undefined;
  const group =
    candidates.length > 0 || leave
      ? { candidates, onJoin: (to: string) => void moveIntoGroup(pageId, to, order), leave }
      : undefined;
  return { onAddSubpage, group, deleteIds };
}

/** The colour a group's chip takes when its first page has none. */
export const DEFAULT_GROUP_COLOR = '#6b7280';

/** A group chip's background and the text colour that reads best on it (black or white, by WCAG contrast). */
export function groupChipColors(color: string | undefined): { background: string; text: string } {
  const background = color ?? DEFAULT_GROUP_COLOR;
  const text = contrastRatio(background, '#ffffff') >= contrastRatio(background, '#111111') ? '#ffffff' : '#111111';
  return { background, text };
}
