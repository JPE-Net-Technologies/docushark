/**
 * Duplicate a writing page, with its subpages (DSK-281).
 *
 * The copy and a copy of each of its subpages go right after the original's
 * group, named "… (Copy)"; the caller opens the copy. The copies keep the family's
 * shape: a copied subpage belongs to the copied page. The copy of a subpage
 * joins the original's group when that group takes subpages made here, and
 * otherwise (a Notion page's family) goes after the whole group as a page of
 * its own. A copy is always an ordinary page: a copied Notion page no longer
 * follows its source.
 *
 * Links between the copied pages point at the copies, as a copied diagram's
 * connectors join the copied shapes, so a copied table of contents jumps
 * within the copy. Block ids stay as they are: they need only be unique on
 * their page, and heading links name the page.
 *
 * Where the text comes from:
 * - **A shared document** keeps a page's text as its shared content
 *   (`prose:<id>`), so each copy is written from the original's, read as JSON,
 *   with the headless `setProse`. Nothing is seeded from HTML as well: two
 *   seeds of one page doubled its body (JP-338, JP-319). Until the document's
 *   shared content has loaded there is nothing to copy from, so Duplicate waits.
 * - **A local document** keeps it in the pages store, so the open page's editor
 *   is flushed into the store first, and the copies take the HTML.
 *
 * A copy made while a shared document is offline waits for the relay like any
 * page made offline (JP-335): it's marked pending-sync, so the reconnect's page
 * list spares it and the handoff uploads it. Its fresh id means its content
 * can't collide with anything.
 */

import type { JSONContent } from '@tiptap/core';
import { nanoid } from 'nanoid';
import { useCollaborationStore } from '../../collaboration/collaborationStore';
import { sharedDocOffline } from '../../collaboration/sharedDocOffline';
import type { YjsDocument } from '../../collaboration/YjsDocument';
import { buildPageFamilyIndex, descendantEntries, familyBlock, type FamilyPage } from '../../services/pageFamilies';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useNotificationStore } from '../../store/notificationStore';
import { isPageDeletePending } from '../../store/pendingPageDeleteStore';
import { usePendingSyncPages } from '../../store/pendingSyncPages';
import { usePersistenceStore } from '../../store/persistenceStore';
import { runPreSaveFlushes } from '../../store/preSaveFlush';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { headingHrefById, headingHrefByIndex, parseHeadingHref } from '../../utils/headingLinks';
import { canTakeSubpages, SUBPAGES_WRITABLE } from './pageGroups';

/** What Duplicate appends to a copied page's name (as for a diagram). */
const COPY_SUFFIX = ' (Copy)';
const PAGE_HREF = 'docushark://page/';

/** A page as the plan reads it. */
export interface DuplicatePlanPage extends FamilyPage {
  name: string;
  color?: string;
}

/** One copy: the page it copies, its own id, and where it belongs. */
export interface PlannedCopy {
  sourceId: string;
  copyId: string;
  name: string;
  color: string | undefined;
  /** The page the copy is a subpage of: a copy, or (for the first) the original's parent. */
  parentId: string | undefined;
}

export interface DuplicatePlan {
  /** In the order they go in: the copy first, then its subpages' copies, depth first. */
  copies: PlannedCopy[];
  /** Where the first copy goes in the page order; the rest follow it. */
  index: number;
}

/**
 * Plan a duplicate of `pageId` and its subpages, or null when the page isn't in
 * the order. Pure: `newId` mints the copies' ids, and `pending` names the pages
 * waiting out a delete's Undo, which aren't copied.
 */
export function planWritingPageDuplicate(
  pages: Record<string, DuplicatePlanPage>,
  pageOrder: string[],
  pageId: string,
  newId: () => string,
  pending: (id: string) => boolean = () => false,
): DuplicatePlan | null {
  const source = pages[pageId];
  if (!source || !pageOrder.includes(pageId)) return null;
  const index = buildPageFamilyIndex(pages, pageOrder);

  const members = [pageId];
  if (SUBPAGES_WRITABLE) {
    for (const { pageId: id } of descendantEntries(index, pageId)) {
      if (pages[id] && !pending(id)) members.push(id);
    }
  }
  const copyOf = new Map(members.map((id) => [id, newId()] as const));

  // The copy stays in the original's group when the group takes subpages made
  // here; otherwise it goes after the original's whole top-level group.
  const parent = index.parentOf.get(pageId);
  const joins = parent !== undefined && canTakeSubpages(pages, index, parent);
  let after = pageId;
  if (!joins) {
    const seen = new Set([pageId]);
    for (let up = index.parentOf.get(pageId); up !== undefined && !seen.has(up); up = index.parentOf.get(up)) {
      seen.add(up);
      after = up;
    }
  }
  const block = familyBlock(index, pageOrder, after);
  const at = pageOrder.indexOf(block[block.length - 1] ?? after) + 1;

  const copies = members.map((id): PlannedCopy => {
    const page = pages[id]!;
    const up = id === pageId ? (joins ? parent : undefined) : copyOf.get(index.parentOf.get(id) ?? '');
    return {
      sourceId: id,
      copyId: copyOf.get(id)!,
      name: `${page.name}${COPY_SUFFIX}`,
      color: page.color,
      parentId: up,
    };
  });
  return { copies, index: at };
}

/** An in-document link pointing at a copied page, pointed at its copy instead. */
export function remapPageHref(href: string, copyOf: ReadonlyMap<string, string>): string {
  const heading = parseHeadingHref(href);
  if (heading) {
    const to = copyOf.get(heading.pageId);
    if (!to) return href;
    return heading.blockId !== undefined ? headingHrefById(to, heading.blockId) : headingHrefByIndex(to, heading.index ?? 0);
  }
  if (href.startsWith(PAGE_HREF)) {
    const to = copyOf.get(href.slice(PAGE_HREF.length));
    return to ? `${PAGE_HREF}${to}` : href;
  }
  return href;
}

/** A page's content (JSON) with its links between copied pages pointed at the copies. */
export function remapLinksInJson(node: JSONContent, copyOf: ReadonlyMap<string, string>): JSONContent {
  const out: JSONContent = { ...node };
  if (node.marks) {
    out.marks = node.marks.map((mark) =>
      mark.type === 'link' && typeof mark.attrs?.['href'] === 'string'
        ? { ...mark, attrs: { ...mark.attrs, href: remapPageHref(mark.attrs['href'], copyOf) } }
        : mark,
    );
  }
  if (node.content) out.content = node.content.map((child) => remapLinksInJson(child, copyOf));
  return out;
}

const DOC_HREF = /(href=)(["'])(docushark:\/\/(?:heading|page)\/[^"']*)\2/g;

/** A page's content (HTML) with its links between copied pages pointed at the copies. */
export function remapLinksInHtml(html: string, copyOf: ReadonlyMap<string, string>): string {
  return html.replace(DOC_HREF, (_match, attr: string, quote: string, href: string) => {
    return `${attr}${quote}${remapPageHref(href, copyOf)}${quote}`;
  });
}

/** Where a writing page's text is kept right now, or that it can't be read yet. */
type ProseSource = { kind: 'shared'; doc: YjsDocument } | { kind: 'local' } | { kind: 'loading' };

function proseSource(): ProseSource {
  const collab = useCollaborationStore.getState();
  const docId = usePersistenceStore.getState().currentDocumentId;
  if (collab.isActive && docId && collab.config?.documentId === docId) {
    // A copy made before the views follow the shared document isn't one of its
    // pages, and goes when they do.
    const doc = collab.isAdopted ? collab.getYjsDocument() : null;
    return doc ? { kind: 'shared', doc } : { kind: 'loading' };
  }
  // A shared document whose session isn't up: its text isn't here to copy.
  const type = docId ? useDocumentRegistry.getState().getRecord(docId)?.type : undefined;
  return type !== undefined && type !== 'local' ? { kind: 'loading' } : { kind: 'local' };
}

/**
 * Duplicate a writing page and its subpages. Returns the copy's id, for the
 * caller to open, or null when nothing was copied (the page is gone, or a
 * shared document's content hasn't loaded yet, which it says).
 */
export function duplicateWritingPage(pageId: string): string | null {
  const source = proseSource();
  if (source.kind === 'loading') {
    useNotificationStore.getState().notify({
      message: 'The document is still loading. Try Duplicate again in a moment.',
      severity: 'info',
    });
    return null;
  }
  if (source.kind === 'local') runPreSaveFlushes();

  const store = useRichTextPagesStore.getState();
  const plan = planWritingPageDuplicate(store.pages, store.pageOrder, pageId, nanoid, isPageDeletePending);
  if (!plan) return null;
  const copyOf = new Map(plan.copies.map((copy) => [copy.sourceId, copy.copyId] as const));

  // Read every page before writing any, so a page that can't be read leaves
  // no half-made copy behind.
  const texts = plan.copies.map((copy) =>
    source.kind === 'shared'
      ? { json: source.doc.getProse(copy.sourceId) }
      : { html: store.pages[copy.sourceId]?.content ?? '' },
  );

  // The pages first, in one go: a local copy carries its text; a shared one
  // gets its shared content next, and no HTML to be seeded from.
  useRichTextPagesStore.getState().insertPageCopies(
    plan.copies.map((copy, i) => {
      const text = texts[i]!;
      return {
        id: copy.copyId,
        name: copy.name,
        color: copy.color,
        parentId: copy.parentId,
        content: 'html' in text ? remapLinksInHtml(text.html, copyOf) : '',
      };
    }),
    plan.index,
  );
  plan.copies.forEach((copy, i) => {
    const text = texts[i]!;
    if ('json' in text && text.json) {
      useCollaborationStore.getState().setProse(copy.copyId, remapLinksInJson(text.json, copyOf));
    }
  });
  if (sharedDocOffline()) {
    const docId = usePersistenceStore.getState().currentDocumentId;
    if (docId) for (const copy of plan.copies) usePendingSyncPages.getState().markPending(copy.copyId, docId);
  }

  return plan.copies[0]!.copyId;
}
