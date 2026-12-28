/**
 * Put this device's copy of the open document back into the workspace, which
 * still lists the document but has lost its content.
 *
 * Only when somebody asks for it. Whichever device's copy goes back first
 * becomes the document for everybody, so the person is asked again if the
 * workspace's list says that it was changed after this copy was made. And the
 * save names the version in that list: if another device was faster, the relay
 * refuses it, and this copy is kept apart.
 *
 * The document takes no edits meanwhile, as before (`notLive.ts`).
 */
import { DOMSerializer } from '@tiptap/pm/model';
import { askWorkspaceFor, joinAgain, noteMissing } from '../collaboration/refusedDocument';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureProseSchema } from '../collaboration/proseSchema';
import type { YjsDocument } from '../collaboration/YjsDocument';
import { resolveDrawOrder } from '../shapes/GroupHierarchy';
import { useNotificationStore } from '../store/notificationStore';
import {
  createDocumentFromPageStore,
  loadDocumentFromStorage,
  putBackOnHost,
  usePersistenceStore,
} from '../store/persistenceStore';
import { copyIsFrom, type DiagramDocument } from '../types/Document';
import { confirmDialog } from '../ui/confirm/confirmStore';
import { formatMoment, formatMoments } from '../utils/formatMoment';
import { keepQueuedWorkApart } from './queuedSaves';
import { transferErrorCode } from './transferErrors';

/** When this device's copy of a document is from: when it last had everything the workspace did. */
export type CopyTime = number | 'unknown';

/** When the copy of the open document on this device is from. Null when there's no copy. */
export function timeOfCopyHere(docId: string): CopyTime | null {
  // Its place was kept when the app started, but its content isn't here.
  if (usePersistenceStore.getState().relayDocContentPending && !useCollaborationStore.getState().isAdopted) return null;
  const stored = loadDocumentFromStorage(docId);
  return stored ? copyIsFrom(stored) : 'unknown';
}

/** The writing pages that have text in the document's Y.Doc, with that text. */
async function sharedText(doc: DiagramDocument, shared: YjsDocument): Promise<Record<string, string>> {
  const withText = Object.keys(doc.richTextPages?.pages ?? {}).filter(
    (pageId) => shared.getDoc().getXmlFragment(`prose:${pageId}`).length > 0,
  );
  if (withText.length === 0) return {};
  const schema = await ensureProseSchema();
  const html = (pageId: string) => {
    const out = document.createElement('div');
    out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(schema.nodeFromJSON(shared.getProse(pageId)).content));
    return out.innerHTML;
  };
  return Object.fromEntries(withText.map((pageId) => [pageId, html(pageId)]));
}

/**
 * The open document as it's seen here. A page that wasn't opened since its last
 * changes arrived is older in the stores than in the Y.Doc its views follow.
 *
 * `textFollows`: the pages whose text is in the Y.Doc. The next sync takes it to
 * the workspace.
 */
async function copyHere(docId: string): Promise<{ doc: DiagramDocument; textFollows: ReadonlySet<string> }> {
  const { currentDocumentName, documents } = usePersistenceStore.getState();
  const { isAdopted, getYjsDocument } = useCollaborationStore.getState();
  const stored = loadDocumentFromStorage(docId) ?? (documents[docId] as DiagramDocument | undefined);
  const doc: DiagramDocument = { ...createDocumentFromPageStore(docId, currentDocumentName, stored), isRelayDocument: true };
  const shared = getYjsDocument();
  if (!shared) return { doc, textFollows: new Set() };

  for (const page of isAdopted ? Object.values(doc.pages) : []) {
    const now = shared.readPageShapes(page.id);
    if (!now) continue;
    page.shapes = now.shapes;
    page.shapeOrder = resolveDrawOrder(now.shapes, now.order).order;
  }
  const text = await sharedText(doc, shared);
  if (doc.richTextPages) {
    const pages = Object.entries(doc.richTextPages.pages).map(([id, page]) => [id, { ...page, content: text[id] ?? page.content }]);
    doc.richTextPages = { ...doc.richTextPages, pages: Object.fromEntries(pages) as typeof doc.richTextPages.pages };
  }
  return { doc, textFollows: new Set(Object.keys(text)) };
}

/** Whether to put back a copy that isn't known to have everything the workspace last did. */
function askFirst(copy: CopyTime, changedAt: number): Promise<boolean> {
  const [here, there] = copy === 'unknown' ? [null, formatMoment(changedAt)] : formatMoments(copy, changedAt);
  return confirmDialog({
    title: 'Put this copy back?',
    message: here
      ? `This device’s copy is from ${here}. The workspace says the document was changed later, on ${there}.`
      : `The workspace says the document was last changed on ${there}. It isn’t known when this device’s copy is from.`,
    details: 'Another device may have a newer copy. The one that is put back becomes the document for everybody.',
    confirmLabel: 'Put this copy back',
  });
}

/** What a person can do about a copy that couldn't be put back. */
function whatToDo(error: unknown): string {
  switch (transferErrorCode(error)) {
    case 'storage_full':
      return 'The workspace has no storage left for it.';
    case 'too_large':
      return 'It’s too large for the workspace.';
    case 'forbidden':
      return 'You don’t have permission to change this document.';
    case 'files_failed':
      return 'Some of its files couldn’t be uploaded. Check your connection and try again.';
    default:
      return 'Check your connection and try again.';
  }
}

/** Put the open document's copy back, if its content is still lost. */
export async function putCopyBack(): Promise<void> {
  const collab = useCollaborationStore.getState;
  const { config, sessionEpoch } = collab();
  // It can be closed, or come back, whenever this waits for something.
  const isLost = () => collab().sessionEpoch === sessionEpoch && collab().joinRefusal === 'content-lost';
  const docId = config?.documentId;
  const time = docId && isLost() ? timeOfCopyHere(docId) : null;
  if (!docId || time === null) return;
  try {
    const { listed, hasContent } = await askWorkspaceFor(docId);
    if (!isLost()) return;
    if (!hasContent) {
      if (!listed) return noteMissing(false);
      const isOlder = time === 'unknown' || listed.modifiedAt > time;
      if (isOlder && !((await askFirst(time, listed.modifiedAt)) && isLost())) return;
    }
    const { doc, textFollows } = await copyHere(docId);
    // Another device was faster if it's there by now, or the save finds another version than the list's.
    const isBack = !hasContent && (await putBackOnHost(doc, listed?.serverVersion ?? 0, textFollows));
    if (!isBack) await keepQueuedWorkApart(doc);
    if (isLost()) joinAgain();
  } catch (error) {
    console.error('[putCopyBack] failed:', error);
    useNotificationStore.getState().error(`Couldn’t put this copy back. ${whatToDo(error)}`);
  }
}
