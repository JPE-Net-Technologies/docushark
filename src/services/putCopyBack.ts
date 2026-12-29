/**
 * Put this device's copy of the open document back into the workspace, which
 * still lists the document but has lost its content.
 *
 * Only when somebody asks for it. Whichever device's copy goes back first
 * becomes the document for everybody, so the person is asked again if the
 * workspace's list says that it was changed after this copy was made, or if
 * nothing says when that was. And the save names the version in that list: if
 * another device was faster, the relay refuses it, and this copy is kept apart.
 *
 * Asked, too, if the copy goes back with text that isn't in the sync data here.
 * A device that has the document open has it in its own, and the two add up.
 *
 * The document takes no edits meanwhile, as before (`notLive.ts`).
 */
import { askWorkspaceFor, joinAgain, joinOnceKeptApart, noteMissing } from '../collaboration/refusedDocument';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { proseHtml } from '../collaboration/proseHtml';
import { ensureProseSchema } from '../collaboration/proseSchema';
import type { YjsDocument } from '../collaboration/YjsDocument';
import { resolveDrawOrder } from '../shapes/GroupHierarchy';
import { useNotificationStore } from '../store/notificationStore';
import { pendingPagesForDoc } from '../store/pendingSyncPages';
import {
  createDocumentFromPageStore,
  isProseHtmlEmpty,
  loadDocumentFromStorage,
  putBackOnHost,
  usePersistenceStore,
} from '../store/persistenceStore';
import { isStorageFull } from '../store/storageFull';
import { copyIsFrom, type CopyTime, type DiagramDocument } from '../types/Document';
import { confirmDialog } from '../ui/confirm/confirmStore';
import { formatMoment, formatMoments } from '../utils/formatMoment';
import { transferErrorCode } from './transferErrors';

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
  return Object.fromEntries(withText.map((pageId) => [pageId, proseHtml(shared, pageId, schema)]));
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
  // Its stored copy may have gone, with the document's sync data still here.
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

/** Whether the copy goes back with text that isn't in the sync data here. Pages made here offline are handed over apart. */
function bringsText({ id: docId, richTextPages }: DiagramDocument, textFollows: ReadonlySet<string>): boolean {
  const apart = new Set([...textFollows, ...pendingPagesForDoc(docId)]);
  return Object.entries(richTextPages?.pages ?? {}).some(([id, { content }]) => !apart.has(id) && !isProseHtmlEmpty(content));
}

const TEXT_TWICE = 'If the document is open on another device, its text can end up in it twice. Close it there first, or put the copy back from there.';

/** Whether to put back a copy that isn't known to have everything the workspace last did. */
function askIfOlder(copy: CopyTime, changedAt: number, canDouble: boolean): Promise<boolean> {
  const [here, there] = copy === 'unknown' ? [null, formatMoment(changedAt)] : formatMoments(copy, changedAt);
  const newer = 'Another device may have a newer copy. The one that is put back becomes the document for everybody.';
  return confirmDialog({
    title: 'Put this copy back?',
    message: here
      ? `This device’s copy is from ${here}. The workspace says the document was changed later, on ${there}.`
      : `The workspace says the document was last changed on ${there}. It isn’t known when this device’s copy is from.`,
    details: canDouble ? `${newer} ${TEXT_TWICE}` : newer,
    confirmLabel: 'Put this copy back',
  });
}

/** What a person can do about a copy that couldn't be put back. */
function whatToDo(error: unknown): string {
  if (isStorageFull(error)) return 'There’s no room left on this device. Free some space and try again.';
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
    let isBack = false;
    if (!hasContent) {
      if (!listed) return noteMissing(false);
      const { doc, textFollows } = await copyHere(docId);
      const isOlder = time === 'unknown' || listed.modifiedAt > time;
      const canDouble = bringsText(doc, textFollows);
      const isAgreed = isOlder
        ? askIfOlder(time, listed.modifiedAt, canDouble)
        : !canDouble || confirmDialog({ title: 'Put this copy back?', message: TEXT_TWICE, confirmLabel: 'Put this copy back' });
      if (!((await isAgreed) && isLost())) return;
      isBack = await putBackOnHost(doc, listed.serverVersion ?? 0, textFollows);
      if (!isLost()) return;
    }
    if (isBack) joinAgain();
    else await joinOnceKeptApart(docId); // another device was faster
  } catch (error) {
    console.error('[putCopyBack] failed:', error);
    useNotificationStore.getState().error(`Couldn’t put this copy back. ${whatToDo(error)}`);
  }
}
