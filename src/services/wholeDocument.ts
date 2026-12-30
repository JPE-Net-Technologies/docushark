/**
 * A workspace document with everything there is of it, for a copy that takes the
 * place of the workspace's.
 *
 * It's taken from the open document, once that is live and in sync. Only there
 * is what was typed here, sent or not, together with what everybody else did.
 * The body the workspace serves is written down every few seconds, so it lacks
 * the last of them, and the copy stored here lacks what others did on pages
 * that weren't open.
 */
import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror';
import { applyUpdate, Doc as YDoc, encodeStateAsUpdate } from 'yjs';
import { RelayError } from '../api/relayClient';
import { collabIdbRoom } from '../collaboration/collabRoom';
import { isCollabContentDoc, isInStep, useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureProseSchema } from '../collaboration/proseSchema';
import { askWorkspaceFor } from '../collaboration/refusedDocument';
import { clearRoomIf } from '../collaboration/syncRoom';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { DocumentVersionError } from '../migrations/documentMigrations';
import { resolveDrawOrder } from '../shapes/GroupHierarchy';
import { deriveBlobReferences } from '../storage/AssetBundler';
import { runBeforeDocumentSwitch } from '../store/autoSaveGuard';
import { relaySessionUsable } from '../store/connectionStore';
import { whyNotLive } from '../store/notLive';
import { usePageStore } from '../store/pageStore';
import { pendingPagesForDoc } from '../store/pendingSyncPages';
import { NoRoomToOpenError, usePersistenceStore, withNotesFromHere } from '../store/persistenceStore';
import { holdsRefusedSave } from '../store/refusedSaves';
import { RelayDocumentUnavailableOfflineError, editorCopy, useRelayDocumentStore } from '../store/relayDocumentStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { wantNone } from '../store/wantedDocument';
import type { DiagramDocument } from '../types/Document';
import { MoveStoppedError, type MoveStop } from './transferErrors';

/** How long the open document gets to be in step: longer than an unreachable relay is waited for (`useRelayOutOfReach`). */
const IN_STEP_WITHIN_MS = 20_000;

const isOpen = (docId: string) => usePersistenceStore.getState().currentDocumentId === docId;

/**
 * Whether the open document has all the workspace does, now, with this device's
 * sync data and the pages made offline: here, or in another tab too (`anywhere`).
 */
function isWhole(docId: string, anywhere = false): boolean {
  const isHere = (id: string) => id in usePageStore.getState().pages || id in useRichTextPagesStore.getState().pages;
  return isOpen(docId) && isInStep(docId) && !pendingPagesForDoc(docId).some((id) => anywhere || isHere(id));
}

/**
 * Why there's no point in waiting for the rest of the open document, if that's
 * known. Its own marks say so, not the read-only gate: that says that it's
 * moving.
 */
function whyItWontCome(docId: string): MoveStop | null {
  if (!isOpen(docId)) return 'closed';
  const reason = whyNotLive(docId);
  if (reason === 'content-lost') return 'content_lost';
  if (reason === 'not-here-yet') return 'not_in_step';
  return isCollabContentDoc(docId) && useCollaborationStore.getState().joinRefusal === 'unlisted' ? 'not_there' : null;
}

async function becomesWhole(docId: string): Promise<void> {
  for (let waited = 0; ; waited += 100) {
    // Another tab hands over the pages it made. After this long there's no such tab any more.
    const isLate = waited >= IN_STEP_WITHIN_MS;
    if (isWhole(docId, !isLate)) return;
    const why = whyItWontCome(docId) ?? (isLate ? 'not_in_step' : null);
    if (why) throw new MoveStoppedError(why);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Bring in what another tab of this browser has written down and not sent: the
 * sync data kept here, which holds it, goes with the document.
 */
async function bringInOtherTabs(docId: string): Promise<void> {
  const { config, getYjsDocument } = useCollaborationStore.getState();
  const shared = getYjsDocument()?.getDoc();
  if (!config || !shared) return;
  try {
    await clearRoomIf(collabIdbRoom(config.serverUrl, docId), (updates) => {
      updates.forEach((update) => applyUpdate(shared, update));
      return false;
    });
  } catch (error) {
    // As when the document opens without it: a browser that keeps no database.
    console.warn('[wholeDocument] this device’s sync data can’t be read:', error);
  }
}

/** Open a workspace document, if it isn't open. Its session brings in what this device hasn't sent. */
export async function openToMove(docId: string): Promise<void> {
  if (!relaySessionUsable()) throw new MoveStoppedError('signed_out');
  // One that was clicked before, and is still being fetched, would open over it.
  wantNone();
  if (isOpen(docId)) return;
  // Opening it replaces the copy stored here, which alone has these.
  if (getSyncStateManager().hasPendingChanges(docId) || holdsRefusedSave(docId)) throw new MoveStoppedError('unsent');
  try {
    const doc = await useRelayDocumentStore.getState().loadRelayDocument(docId);
    usePersistenceStore.getState().loadRemoteDocument(doc);
  } catch (error) {
    if (error instanceof NoRoomToOpenError) throw new MoveStoppedError('no_room');
    if (error instanceof DocumentVersionError) throw new MoveStoppedError('unreadable');
    if (error instanceof RelayDocumentUnavailableOfflineError) throw new MoveStoppedError('not_in_step');
    if (error instanceof RelayError && error.status === 404) throw new MoveStoppedError(await whyNoContent(docId));
    if (error instanceof RelayError && error.status === 410) throw new MoveStoppedError('not_there');
    throw error;
  }
}

/** Why the workspace didn't have the content of a document. This device's list of what's there can be old. */
async function whyNoContent(docId: string): Promise<MoveStop> {
  const { listed, hasContent } = await askWorkspaceFor(docId);
  if (hasContent) return 'not_in_step';
  return listed ? 'content_lost' : 'not_there';
}

/** The text of these writing pages, as they're stored. A page without any shared text isn't in it. */
function readText(shared: YDoc, pageIds: string[], schema: Schema): Record<string, string> {
  // From a copy, since y-prosemirror deletes what the schema doesn't know from
  // what it reads. It's something a newer version wrote, say. Without it, the
  // personal copy wouldn't be whole.
  const copy = new YDoc();
  applyUpdate(copy, encodeStateAsUpdate(shared));
  let isCut = false;
  copy.on('update', () => (isCut = true));
  const text: Record<string, string> = {};
  for (const id of pageIds) {
    const fragment = copy.getXmlFragment(`prose:${id}`);
    if (fragment.length === 0) continue;
    const page = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    const out = document.createElement('div');
    out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(page.content));
    text[id] = out.innerHTML;
  }
  copy.destroy();
  if (isCut) throw new MoveStoppedError('unreadable');
  return text;
}

/**
 * The open document as it is now, once everything of it is here. Nothing that
 * arrives is let in between reading it and the answer, so what follows at once
 * has the latest.
 */
export async function takeWhole(docId: string): Promise<DiagramDocument> {
  const schema = await ensureProseSchema();
  await becomesWhole(docId);
  await bringInOtherTabs(docId);
  if (!isWhole(docId)) throw new MoveStoppedError(whyItWontCome(docId) ?? 'not_in_step');
  // As before any switch, for a page deletion waiting out its Undo. Nothing
  // waits on a save: this reads the open document itself.
  runBeforeDocumentSwitch();

  const open = editorCopy(docId);
  const shared = useCollaborationStore.getState().getYjsDocument();
  if (!open || !shared) throw new MoveStoppedError('unreadable');
  // Notes don't sync: another tab's are in the stored copy.
  const doc = withNotesFromHere(open);
  // A page that isn't open here is older in the stores than in the Y.Doc.
  doc.pages = Object.fromEntries(
    Object.entries(doc.pages).map(([id, page]) => {
      const now = shared.readPageShapes(id);
      return [id, now ? { ...page, shapes: now.shapes, shapeOrder: resolveDrawOrder(now.shapes, now.order).order } : page];
    }),
  );
  if (doc.richTextPages) {
    const { pages } = doc.richTextPages;
    const text = readText(shared.getDoc(), Object.keys(pages), schema);
    doc.richTextPages = {
      ...doc.richTextPages,
      pages: Object.fromEntries(Object.entries(pages).map(([id, page]) => [id, { ...page, content: text[id] ?? page.content }])),
    };
  }
  const tags = shared.getTags();
  if (tags) doc.tags = tags;
  doc.blobReferences = deriveBlobReferences(doc);
  return doc;
}
