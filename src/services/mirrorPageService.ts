/**
 * Mirror page service (JP-415) — create, refresh, and detach prose pages that
 * mirror an external resource (Notion first). Provider-agnostic: all provider
 * logic lives in the cloud control plane; this service consumes its
 * materialized output (`proseHtml` with `blob://<sha256>` refs already
 * substituted) and writes through the editor's own CRDT rails:
 *
 *   fetch (webClient) → createPage → YjsDocument.setProse (merge-safe
 *   fragment diff) → setPageMirror (rides the JP-339 page list to peers)
 *
 * Requirements enforced here, not assumed: a LIVE collaborative workspace doc
 * (the fetch already ingested blobs into that workspace's relay, and the
 * fragment write needs the shared Y.Doc), and a loaded prose chunk (the
 * registered schema parses the HTML — guaranteed in practice, the user is in
 * the editor when adding a page).
 */

import { DOMParser as PMDOMParser } from '@tiptap/pm/model';
import type { JSONContent } from '@tiptap/core';

import {
  webClient,
  type ExternalResource,
  type FetchedMirrorContent,
  type ImportWarningInfo,
  type MirrorSourceRef,
} from '../api/webClient';
import { getProseSchema } from '../collaboration/proseSchema';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import type { YjsDocument } from '../collaboration/YjsDocument';
import { workspaceFullLately } from '../store/connectionStore';
import { activeDocReadOnlyReason, readOnlyNotice } from '../store/documentRegistry';
import { usePersistenceStore } from '../store/persistenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { mayAddToWorkspace } from '../store/workspaceRole';
import type { PageMirrorMeta } from '../types/PageMirror';
import { buildPageFamilyIndex, externalKey, subtreeInsertionIndex } from './pageFamilies';

/** A mirror operation the user can understand failed — message is UI-ready. */
export class MirrorPageError extends Error {
  constructor(
    public readonly code: 'no_live_doc' | 'not_a_mirror' | 'fetch_failed' | 'doc_changed' | 'views_only',
    message: string,
  ) {
    super(message);
    this.name = 'MirrorPageError';
  }
}

export interface MirrorPageDeps {
  /** Fetch override (tests). Defaults to the control-plane client. */
  fetchResource?: (provider: string, externalId: string) => Promise<FetchedMirrorContent>;
  /** Shared-doc override (tests). Defaults to the live collab session's. */
  yjsDoc?: YjsDocument;
  now?: () => number;
}

export interface MirrorPageResult {
  pageId: string;
  /** Constructs the provider transform couldn't mirror faithfully. */
  warnings: ImportWarningInfo[];
  /** Child resources the source carried at fetch time (JP-475) — best-effort;
   *  empty against an older control plane. */
  childRefs: ExternalResource[];
}

/**
 * The live session's shared doc when it is bound to the document that is OPEN,
 * else null. A stale binding (a doc switch that kept the previous session)
 * would write the mirror into the previously open document (DSK-192).
 *
 * Null too for a document that takes no edits, and until its views follow the
 * shared doc: a page written before that is there twice for everybody once the
 * workspace's own copy of it arrives.
 */
function boundYjsDoc(): YjsDocument | null {
  const collab = useCollaborationStore.getState();
  const yjsDoc = collab.getYjsDocument();
  const openDocId = usePersistenceStore.getState().currentDocumentId;
  if (!collab.isActive || !yjsDoc || collab.config?.documentId !== openDocId) return null;
  return collab.isAdopted && activeDocReadOnlyReason() === null ? yjsDoc : null;
}

/** Why {@link boundYjsDoc} has none, and what can be done about it. */
function whyNotBound(): string {
  const reason = activeDocReadOnlyReason();
  if (reason) return `${readOnlyNotice(reason)}, so no page can be added or refreshed.`;
  const { isActive, isAdopted, config } = useCollaborationStore.getState();
  if (isActive && !isAdopted && config?.documentId === usePersistenceStore.getState().currentDocumentId) {
    return 'The document is still opening. Try again in a moment.';
  }
  return 'Mirror pages need a workspace document. Open one, or move this document to your workspace, and try again.';
}

/**
 * Can a mirror page be added to the open document right now? The same test
 * the add itself makes, so an entry point that asks never offers an add that
 * would fail (DSK-194): a local document, or one whose session isn't live, has
 * no shared doc to write the page into.
 */
export function canAddMirrorPage(): boolean {
  return boundYjsDoc() !== null;
}

function resolveYjsDoc(deps: MirrorPageDeps): YjsDocument {
  if (deps.yjsDoc) return deps.yjsDoc;
  const yjsDoc = boundYjsDoc();
  if (!yjsDoc) throw new MirrorPageError('no_live_doc', whyNotBound());
  return yjsDoc;
}

/**
 * Re-check the binding after a network await. The user can switch documents
 * while the provider fetch is in flight; writing then would land in whichever
 * document the resolved Y.Doc belongs to, not the one now open (DSK-192).
 */
function assertStillBound(expected: YjsDocument, deps: MirrorPageDeps): void {
  if (deps.yjsDoc) return;
  let current: YjsDocument | null = null;
  try {
    current = resolveYjsDoc(deps);
  } catch {
    current = null;
  }
  if (current !== expected) {
    throw new MirrorPageError(
      'doc_changed',
      'The document changed while the page was loading, so nothing was added. Try again.',
    );
  }
}

function defaultFetch(provider: string, externalId: string): Promise<FetchedMirrorContent> {
  return webClient.fetchIntegrationResource(provider, externalId);
}

/** Parse control-plane prose HTML with the registered editor schema (lenient —
 *  fits-to-schema, never throws on content; throws only if no editor loaded). */
function proseJsonFromHtml(html: string): JSONContent {
  const schema = getProseSchema();
  const dom = new window.DOMParser().parseFromString(html, 'text/html');
  return PMDOMParser.fromSchema(schema).parse(dom.body).toJSON() as JSONContent;
}

function mirrorMetaFrom(
  sourceRef: MirrorSourceRef,
  syncedAt: number,
  parentExternalId?: string,
): PageMirrorMeta {
  return {
    provider: sourceRef.provider,
    externalId: sourceRef.externalId,
    syncedAt,
    ...(sourceRef.url ? { url: sourceRef.url } : {}),
    ...(sourceRef.iconEmoji ? { iconEmoji: sourceRef.iconEmoji } : {}),
    ...(sourceRef.version ? { version: sourceRef.version } : {}),
    ...(parentExternalId ? { parentExternalId } : {}),
  };
}

export interface AddMirrorPageOpts {
  /** Insert position in `pageOrder` (default: append). */
  index?: number;
  /** Stamp the new page as a subpage of this source (JP-475). */
  parentExternalId?: string;
  /** Make the new page active (default true; batch ingest passes false). */
  activate?: boolean;
  /** Told as each step begins, for a progress line (DSK-194). */
  onStage?: (stage: MirrorAddStage) => void;
}

/**
 * The steps of adding a mirror page. `fetching` covers the source and its
 * images: the control plane ingests images during the same fetch, so the two
 * are one step from here.
 */
export type MirrorAddStage = 'fetching' | 'adding';

/**
 * Mirror one external resource into a NEW read-only page of the open document
 * and (by default) make it active. Returns the page id + the provider's
 * fidelity warnings (surface them — silently dropped content erodes trust in
 * mirrors) + the source's child refs (the subpage-ingestion input).
 */
export async function addMirrorPage(
  provider: string,
  externalId: string,
  deps: MirrorPageDeps = {},
  opts: AddMirrorPageOpts = {},
): Promise<MirrorPageResult> {
  const yjsDoc = resolveYjsDoc(deps);
  opts.onStage?.('fetching');
  const fetched = await (deps.fetchResource ?? defaultFetch)(provider, externalId);
  assertStillBound(yjsDoc, deps);
  opts.onStage?.('adding');
  const content = proseJsonFromHtml(fetched.proseHtml);

  const pages = useRichTextPagesStore.getState();
  const pageId = pages.createPage(
    fetched.title || 'Untitled mirror',
    undefined,
    undefined,
    opts.index !== undefined ? { index: opts.index } : undefined,
  );
  yjsDoc.setProse(pageId, content);
  pages.setPageMirror(pageId, mirrorMetaFrom(fetched.sourceRef, (deps.now ?? Date.now)(), opts.parentExternalId));
  if (opts.activate !== false) pages.setActivePage(pageId);

  return { pageId, warnings: fetched.warnings, childRefs: fetched.childRefs ?? [] };
}

/** How long a new document's session gets to bind before an import gives up. */
const BIND_TIMEOUT_MS = 15_000;
const BIND_POLL_MS = 100;

/**
 * Resolve once a document that was only just created is ready for the mirror
 * page. Written before its views follow the shared doc, the page would be
 * replaced by the relay's page list a moment later, and the rename by its name
 * (both seen on the local stack).
 */
function untilMirrorTarget(docId: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const look = (): void => {
      if (usePersistenceStore.getState().currentDocumentId !== docId) {
        clearInterval(timer);
        reject(
          new MirrorPageError(
            'doc_changed',
            'Another document was opened before the page was in its new one, so the page was not imported. Import it again.',
          ),
        );
      } else if (canAddMirrorPage()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(
          new MirrorPageError(
            'no_live_doc',
            'The new document did not connect to your workspace in time, so the page was not added. Open the document and add it from Tools.',
          ),
        );
      }
    };
    const timer = setInterval(look, BIND_POLL_MS);
    look();
  });
}

export interface ImportAsNewDocumentDeps {
  /** Fetch override (tests). Defaults to the control-plane client. */
  fetchResource?: (provider: string, externalId: string) => Promise<FetchedMirrorContent>;
  /** How long to wait for the new document's session (tests shorten it). */
  bindTimeoutMs?: number;
}

/**
 * Import one external resource as a NEW workspace document whose first page is
 * its mirror, named after it (DSK-194). The one import model: the document
 * browser's New > From <provider> and the account site's "Import a page" (handed
 * off to the editor) both come here, so an import is the same thing wherever it
 * starts.
 *
 * The source is fetched before anything is created, so a failed fetch leaves no
 * empty document behind. The new document opens in place of the current one.
 */
export async function importAsNewDocument(
  provider: string,
  externalId: string,
  opts: { onStage?: (stage: MirrorAddStage) => void } = {},
  deps: ImportAsNewDocumentDeps = {},
): Promise<MirrorPageResult> {
  if (!mayAddToWorkspace()) {
    throw new MirrorPageError('views_only', 'You can only view this workspace, so nothing can be imported into it.');
  }
  if (workspaceFullLately()) {
    throw new MirrorPageError(
      'no_live_doc',
      "Your workspace is full right now, so the page was not imported. Try again when there's room.",
    );
  }
  opts.onStage?.('fetching');
  const fetched = await (deps.fetchResource ?? defaultFetch)(provider, externalId);
  opts.onStage?.('adding');
  const created = await usePersistenceStore.getState().newWorkspaceDocument();
  if (!created.ok) {
    throw new MirrorPageError(
      'no_live_doc',
      `Couldn't create a document in your workspace (${created.error}), so the page was not imported.`,
    );
  }
  await untilMirrorTarget(created.docId, deps.bindTimeoutMs ?? BIND_TIMEOUT_MS);
  // The page(s) a new document starts with, read once its session has adopted.
  const starterIds = [...useRichTextPagesStore.getState().pageOrder];
  const result = await addMirrorPage(provider, externalId, { fetchResource: async () => fetched }, { index: 0 });
  dropBlankStarterPages(starterIds);
  usePersistenceStore.getState().renameDocument(fetched.title || 'Untitled mirror');
  return result;
}

/**
 * Delete the pages a just-created document started with, once the import's
 * page is in, if nothing has been written in them (DSK-206). Kept, the empty
 * default writing page sat beside the import as its second tab.
 */
function dropBlankStarterPages(starterIds: readonly string[]): void {
  const yjsDoc = boundYjsDoc();
  for (const id of starterIds) {
    const pages = useRichTextPagesStore.getState();
    const page = pages.pages[id];
    if (page && isBlankWritingPage(id, page.content, yjsDoc)) pages.deletePage(id);
  }
}

/** Only empty paragraphs, or nothing: in the shared prose and the stored HTML alike. */
function isBlankWritingPage(id: string, html: string, yjsDoc: YjsDocument | null): boolean {
  const shared = yjsDoc?.getProse(id) ?? null;
  const sharedBlank = (shared?.content ?? []).every((block) => block.type === 'paragraph' && !block.content?.length);
  const htmlBlank = html.replace(/<p(?:\s[^>]*)?>(?:\s|&nbsp;|<br\s*\/?>)*<\/p>/gi, '').trim() === '';
  return sharedBlank && htmlBlank;
}

/**
 * Re-fetch a mirror page's source and update content (merge-safe fragment
 * diff), title (follows the source), and provenance stamps in place.
 * `parentExternalId` is CLIENT-side provenance the server never echoes — it
 * must be carried over, or refreshing a subpage silently orphans its family.
 */
export async function refreshMirrorPage(pageId: string, deps: MirrorPageDeps = {}): Promise<MirrorPageResult> {
  const page = useRichTextPagesStore.getState().pages[pageId];
  const mirror = page?.mirror;
  if (!page || !mirror) {
    throw new MirrorPageError('not_a_mirror', 'This page is not a mirror — nothing to refresh.');
  }
  const yjsDoc = resolveYjsDoc(deps);
  const fetched = await (deps.fetchResource ?? defaultFetch)(mirror.provider, mirror.externalId);
  assertStillBound(yjsDoc, deps);

  yjsDoc.setProse(pageId, proseJsonFromHtml(fetched.proseHtml));
  const pages = useRichTextPagesStore.getState();
  if (fetched.title && fetched.title !== page.name) {
    pages.renamePage(pageId, fetched.title);
  }
  pages.setPageMirror(pageId, mirrorMetaFrom(fetched.sourceRef, (deps.now ?? Date.now)(), mirror.parentExternalId));

  return { pageId, warnings: fetched.warnings, childRefs: fetched.childRefs ?? [] };
}

/**
 * Detach a mirror page: clear its provenance so it becomes a normal editable
 * page. Content stays exactly as last synced. Irreversible (re-adding creates
 * a new mirror page) — confirm in the UI before calling. Detaching a family
 * parent leaves its subpages as roots (derivation orphans, no cascades).
 */
export function detachMirrorPage(pageId: string): void {
  const page = useRichTextPagesStore.getState().pages[pageId];
  if (!page?.mirror) {
    throw new MirrorPageError('not_a_mirror', 'This page is not a mirror — nothing to detach.');
  }
  useRichTextPagesStore.getState().setPageMirror(pageId, undefined);
}

// ---------------------------------------------------------------------------
// Subpage ingestion (JP-475)
// ---------------------------------------------------------------------------

/** Inter-request delay for batch ingest — Notion allows ~3 req/s and neither
 *  the control plane nor the framework retries a 429 (it surfaces as 502). */
const INGEST_DELAY_MS = 350;
/** Recursion floor/ceiling: children of the requested parent are depth 1. */
const MAX_INGEST_DEPTH = 3;
/** Pages per ingest run — bounds latency, storage growth, and rate exposure. */
const MAX_INGEST_TOTAL = 25;

export interface SubpageCandidate {
  externalId: string;
  title: string;
  url?: string;
  /** 'present' = a mirror of this source already exists in the document. */
  status: 'new' | 'present';
}

export interface SubpageListing {
  parentPageId: string;
  provider: string;
  /** The parent's children as of the fresh fetch, in source order. */
  candidates: SubpageCandidate[];
  /** In-doc subpages of this parent NOT seen in the latest fetch — possibly
   *  nested deeper than the fetch budget, possibly removed at source. Info
   *  only; never auto-deleted. */
  unseen: { pageId: string; name: string }[];
  /** Warnings from the parent refresh that rode along. */
  warnings: ImportWarningInfo[];
}

/**
 * Fresh listing for the ingest dialog. Refreshes the parent (ingestion always
 * works against current source state — the fetch is the refresh) and diffs its
 * `childRefs` against the document's existing mirrors.
 */
export async function listSubpages(parentPageId: string, deps: MirrorPageDeps = {}): Promise<SubpageListing> {
  const parentMirror = useRichTextPagesStore.getState().pages[parentPageId]?.mirror;
  if (!parentMirror) {
    throw new MirrorPageError('not_a_mirror', 'This page is not a mirror — subpages come from the source.');
  }
  const { warnings, childRefs } = await refreshMirrorPage(parentPageId, deps);

  const state = useRichTextPagesStore.getState();
  const index = buildPageFamilyIndex(state.pages, state.pageOrder);
  const candidates: SubpageCandidate[] = childRefs.map((c) => ({
    externalId: c.externalId,
    title: c.title,
    ...(c.url ? { url: c.url } : {}),
    status: index.byExternal.has(externalKey(parentMirror.provider, c.externalId)) ? 'present' : 'new',
  }));

  const seen = new Set(childRefs.map((c) => c.externalId));
  const unseen = (index.childrenOf.get(parentPageId) ?? [])
    .filter((id) => {
      const m = state.pages[id]?.mirror;
      return m !== undefined && !seen.has(m.externalId);
    })
    .map((id) => ({ pageId: id, name: state.pages[id]?.name ?? 'Untitled' }));

  return { parentPageId, provider: parentMirror.provider, candidates, unseen, warnings };
}

export interface IngestSubpagesOpts {
  /** Also ingest the children's children (depth-capped). */
  recurse?: boolean;
  onProgress?: (done: number, total: number, currentTitle: string) => void;
  signal?: AbortSignal;
}

export interface IngestOutcome {
  added: number;
  skipped: number;
  failed: { title: string; message: string }[];
  warnings: ImportWarningInfo[];
  /** Children left out by the per-run total/depth caps. */
  truncated: number;
  /** True when the run stopped early (cancel, or the active doc changed). */
  aborted: boolean;
}

interface IngestQueueItem {
  externalId: string;
  title: string;
  parentPageId: string;
  depth: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ingest the selected subpages of a mirror page, sequentially (provider rate
 * limits; failures collect instead of stopping the run). Each child lands
 * directly after its parent's contiguous block, so the physical order reads
 * depth-first out of the box. Race-guarded: a child a collab peer mirrored
 * mid-run is skipped, and the run aborts if the active document changes.
 */
export async function ingestSubpages(
  parentPageId: string,
  selection: { externalId: string; title: string }[],
  opts: IngestSubpagesOpts = {},
  deps: MirrorPageDeps = {},
): Promise<IngestOutcome> {
  const parentMirror = useRichTextPagesStore.getState().pages[parentPageId]?.mirror;
  if (!parentMirror) {
    throw new MirrorPageError('not_a_mirror', 'This page is not a mirror — subpages come from the source.');
  }
  const provider = parentMirror.provider;
  const docAtStart = usePersistenceStore.getState().currentDocumentId;

  const outcome: IngestOutcome = { added: 0, skipped: 0, failed: [], warnings: [], truncated: 0, aborted: false };
  const queue: IngestQueueItem[] = selection.map((s) => ({ ...s, parentPageId, depth: 1 }));
  let processed = 0;

  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined) break;

    if (opts.signal?.aborted || usePersistenceStore.getState().currentDocumentId !== docAtStart) {
      outcome.aborted = true;
      break;
    }
    if (processed >= MAX_INGEST_TOTAL) {
      outcome.truncated = queue.length + 1;
      break;
    }

    const state = useRichTextPagesStore.getState();
    const index = buildPageFamilyIndex(state.pages, state.pageOrder);

    // Peer race: someone mirrored this source while the run was underway.
    if (index.byExternal.has(externalKey(provider, item.externalId))) {
      outcome.skipped += 1;
      continue;
    }
    // The parent page can vanish mid-run (peer delete); land the child at the
    // end rather than dropping it — the derivation treats it as an orphan-root.
    const parentPage = state.pages[item.parentPageId];
    const parentExternalId = parentPage?.mirror?.externalId ?? parentMirror.externalId;

    opts.onProgress?.(processed, processed + queue.length + 1, item.title);
    if (processed > 0) await sleep(INGEST_DELAY_MS);

    try {
      const result = await addMirrorPage(provider, item.externalId, deps, {
        index: subtreeInsertionIndex(index, state.pageOrder, item.parentPageId),
        parentExternalId,
        activate: false,
      });
      outcome.added += 1;
      outcome.warnings.push(...result.warnings);
      if (opts.recurse && result.childRefs.length > 0) {
        if (item.depth >= MAX_INGEST_DEPTH) {
          outcome.truncated += result.childRefs.length;
        } else {
          queue.push(
            ...result.childRefs.map((c) => ({
              externalId: c.externalId,
              title: c.title,
              parentPageId: result.pageId,
              depth: item.depth + 1,
            })),
          );
        }
      }
    } catch (e) {
      outcome.failed.push({ title: item.title, message: e instanceof Error ? e.message : 'Fetch failed.' });
    }
    processed += 1;
  }

  return outcome;
}
