/**
 * Page families (JP-475, DSK-262) — pure derivation of the LOGICAL subpage
 * tree, decoupled from the PHYSICAL page sequence.
 *
 * A writing page's parent is, in this order:
 *  1. its `parentId` (DSK-262), when that names another page in the document;
 *  2. for a mirrored page, the page mirroring its source's parent, found by
 *     chaining `PageMirrorMeta.parentExternalId` → `externalId` among the
 *     document's mirror pages of the same provider (JP-475).
 * A page whose parent is gone (deleted or detached) is a root.
 *
 * The two axes never merge: `pageOrder` stays a flat array (it is the print
 * order). Adding and moving subpages keep a family contiguous, but an older
 * build could scatter one by dragging, so a family's physical *block* is the
 * contiguous descendant run starting at its root, while the logical tree (the
 * Navigator, the Pages sheet) renders complete regardless of scatter.
 *
 * Everything here is pure over `(pages, pageOrder)` snapshots — no store
 * imports, no React — so it unit-tests directly and the tab strip, the
 * Navigator and the page bar consume one implementation.
 */

import type { PageMirrorMeta } from '../types/PageMirror';

/** The minimal page shape the derivation needs (RichTextPage satisfies it). */
export interface FamilyPage {
  id: string;
  mirror?: PageMirrorMeta;
  /** The page this one is a subpage of (DSK-262). */
  parentId?: string;
}

export interface PageFamilyIndex {
  /** `(provider, externalId)` → owning pageId, for mirror pages in the doc. */
  byExternal: Map<string, string>;
  /** parent pageId → child pageIds, in `pageOrder` sequence. */
  childrenOf: Map<string, string[]>;
  /** child pageId → parent pageId (only when the parent page is in the doc,
   *  and the edge is not part of a cycle). */
  parentOf: Map<string, string>;
}

export function externalKey(provider: string, externalId: string): string {
  return `${provider}:${externalId}`;
}

/**
 * Build the family index for one page-list snapshot. Only pages in `pageOrder`
 * take part, as children or as parents. Cycle-defensive: an edge that would
 * close a loop is dropped (its child renders as a root) rather than ever
 * looping a traversal.
 */
export function buildPageFamilyIndex(
  pages: Record<string, FamilyPage>,
  pageOrder: string[],
): PageFamilyIndex {
  const listed = new Set(pageOrder.filter((id) => pages[id] !== undefined));
  const byExternal = new Map<string, string>();
  for (const id of pageOrder) {
    const m = pages[id]?.mirror;
    if (m) byExternal.set(externalKey(m.provider, m.externalId), id);
  }

  const parentOf = new Map<string, string>();
  for (const id of pageOrder) {
    const page = pages[id];
    if (!page) continue;
    const explicit = page.parentId;
    if (explicit !== undefined && explicit !== id && listed.has(explicit)) {
      parentOf.set(id, explicit);
      continue;
    }
    const m = page.mirror;
    if (!m?.parentExternalId) continue;
    const parentId = byExternal.get(externalKey(m.provider, m.parentExternalId));
    if (parentId !== undefined && parentId !== id) parentOf.set(id, parentId);
  }

  // Break cycles: walk each page toward the root; any edge that revisits a
  // node in the current walk is removed (deterministic — earlier pages win).
  for (const start of pageOrder) {
    const seen = new Set<string>([start]);
    let cur = start;
    for (;;) {
      const parent = parentOf.get(cur);
      if (parent === undefined) break;
      if (seen.has(parent)) {
        parentOf.delete(cur);
        break;
      }
      seen.add(parent);
      cur = parent;
    }
  }

  const childrenOf = new Map<string, string[]>();
  for (const id of pageOrder) {
    const parent = parentOf.get(id);
    if (parent === undefined) continue;
    const list = childrenOf.get(parent);
    if (list) list.push(id);
    else childrenOf.set(parent, [id]);
  }

  return { byExternal, childrenOf, parentOf };
}

/** True when the page has no in-doc parent (top-level in every surface). */
export function isFamilyRoot(index: PageFamilyIndex, pageId: string): boolean {
  return !index.parentOf.has(pageId);
}

/** One node of the logical tree, depth relative to the requested root. */
export interface FamilyTreeEntry {
  pageId: string;
  depth: number;
}

/**
 * Depth-first flatten of a page's LOGICAL descendants (excluding the page
 * itself), children in `pageOrder` sequence. Complete regardless of physical
 * scatter.
 */
export function descendantEntries(index: PageFamilyIndex, pageId: string, depth = 1): FamilyTreeEntry[] {
  const out: FamilyTreeEntry[] = [];
  for (const child of index.childrenOf.get(pageId) ?? []) {
    out.push({ pageId: child, depth });
    out.push(...descendantEntries(index, child, depth + 1));
  }
  return out;
}

/** Whether `pageId` is `ancestorId` itself or one of its logical descendants. */
export function isSelfOrDescendant(index: PageFamilyIndex, pageId: string, ancestorId: string): boolean {
  let cur: string | undefined = pageId;
  const seen = new Set<string>();
  while (cur !== undefined && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = index.parentOf.get(cur);
  }
  return false;
}

/**
 * The PHYSICAL block a root drags as one unit: the root plus the contiguous
 * run of its descendants directly following it in `pageOrder`. Descendants the
 * user moved elsewhere stay where the user put them.
 */
export function familyBlock(index: PageFamilyIndex, pageOrder: string[], rootId: string): string[] {
  const start = pageOrder.indexOf(rootId);
  if (start === -1) return [];
  const descendants = new Set(descendantEntries(index, rootId).map((e) => e.pageId));
  const block = [rootId];
  for (let i = start + 1; i < pageOrder.length; i++) {
    const id = pageOrder[i];
    if (id === undefined || !descendants.has(id)) break;
    block.push(id);
  }
  return block;
}

/**
 * Where a new child of `parentId` goes: directly after the parent's contiguous
 * block, so out of the box the physical order reads depth-first. Falls back to
 * appending when the parent left the order.
 */
export function subtreeInsertionIndex(
  index: PageFamilyIndex,
  pageOrder: string[],
  parentId: string,
): number {
  const start = pageOrder.indexOf(parentId);
  if (start === -1) return pageOrder.length;
  return start + familyBlock(index, pageOrder, parentId).length;
}
