/**
 * What a queued save may do when it replays (DSK-320).
 *
 * A queued save is a whole document. Sent for one the workspace already has, it
 * replaces everything done there since. The relay can't refuse it as out of
 * date either: live edits don't raise a document's version. So a queued save
 * only ever adds a document. Work on one that the workspace has is kept apart,
 * as a personal copy. One of a document whose content the workspace has lost
 * waits: which device's copy goes back is for people to say (`putCopyBack.ts`).
 *
 * Few saves get here. Work on an open workspace document goes into its Y.Doc,
 * which merges. These are the saves an earlier version queued after signing
 * out, and those of a document the relay doesn't know.
 */
import type { JSONContent } from '@tiptap/core';
import { DOMParser as ProseParser, DOMSerializer, type Node as ProseNode, type Schema } from '@tiptap/pm/model';
import { RelayError } from '../api/relayClient';
import { isCollabContentDoc } from '../collaboration/collaborationStore';
import { prefetchYdoc } from '../collaboration/prefetchYdoc';
import { ensureProseSchema } from '../collaboration/proseSchema';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { useNotificationStore } from '../store/notificationStore';
import { ensureDocBlobsLocal } from '../store/offlineAvailability';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { getDocProvider } from '../store/relayDocumentStore';
import { hasNotes } from '../store/storageRoom';
import { getTrashItem } from '../storage/TrashStorage';
import { asPersonalCopy } from '../store/trashStore';
import type { DiagramDocument } from '../types/Document';
import { isThere } from './offlineCopies';
import { openDocumentById } from './openDocument';

/** A node without the ids its blocks are given. */
function withoutIds({ attrs, content, ...node }: JSONContent): JSONContent {
  const out: JSONContent = { ...node };
  if (attrs) {
    const { id: _id, ...kept } = attrs;
    if (Object.keys(kept).length > 0) out.attrs = kept;
  }
  if (content) out.content = content.map(withoutIds);
  return out;
}

/** Elements that carry content of their own, whatever their attributes. */
const CONTENT_TAGS = new Set(['IMG', 'IFRAME', 'VIDEO', 'AUDIO', 'EMBED', 'OBJECT', 'SVG', 'MATH', 'TABLE', 'CANVAS']);

/** What markup carries that a model of it must keep: its text, and its elements' data attributes, sources and content tags. */
function carried(root: Element): { text: string; features: Set<string> } {
  const features = new Set<string>();
  root.querySelectorAll('*').forEach((element) => {
    // SVG and MathML elements keep lowercase tag names in an HTML document.
    const tag = element.tagName.toUpperCase();
    if (CONTENT_TAGS.has(tag)) features.add(tag);
    for (const { name, value } of Array.from(element.attributes)) {
      if (name.startsWith('data-') || name === 'src' || name === 'href') features.add(`${name}=${value}`);
    }
  });
  // Without any whitespace: the parser trims each block's edges, which is
  // layout, not work.
  return { text: (root.textContent ?? '').replace(/\s+/g, ''), features };
}

/** Whether the model holds everything the markup does: nothing this build can't represent was dropped. */
function keepsEverything(body: HTMLElement, doc: ProseNode, schema: Schema): boolean {
  const out = document.createElement('div');
  out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
  const before = carried(body);
  const after = carried(out);
  return before.text === after.text && [...before.features].every((feature) => after.features.has(feature));
}

/** A paragraph with nothing in it but spaces. */
function isBlank(block: ProseNode): boolean {
  let textOnly = true;
  block.forEach((child) => {
    if (!child.isText) textOnly = false;
  });
  return block.type.name === 'paragraph' && textOnly && block.textContent.trim() === '';
}

/**
 * A writing page as it reads: the editor's model of it, text verbatim, without
 * the ids its blocks are given, and nothing for an empty page. The model, not
 * the markup: the relay and the editor write the same document differently,
 * and spaces in code are part of the work.
 *
 * Markup this build can't fully represent (written by a newer one, say) is
 * kept as markup, so it never reads as the same as anything it isn't.
 */
function reading(html: string, schema: Schema | null): JSONContent | { markup: string } | '' {
  if (!html.trim()) return '';
  if (!schema) throw new Error('A writing page needs the prose schema to be compared');
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const doc = ProseParser.fromSchema(schema).parse(body);
  let isEmpty = true;
  doc.forEach((block) => {
    if (!isBlank(block)) isEmpty = false;
  });
  if (isEmpty) return '';
  if (!keepsEverything(body, doc, schema)) {
    body.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
    return { markup: body.innerHTML };
  }
  return withoutIds(doc.toJSON() as JSONContent);
}

/** Whether a document has any writing to compare. */
function hasWriting(doc: DiagramDocument): boolean {
  return Object.values(doc.richTextPages?.pages ?? {}).some((page) => Boolean(page.content?.trim()));
}

/** The boards and their notes, without which board is open and whether they show. Nothing when there are no notes. */
function notesOf(doc: DiagramDocument): object {
  const { boards, notes } = (doc.whiteboard ?? {}) as { boards?: unknown; notes?: unknown };
  return hasNotes(doc) ? { boards, notes } : {};
}

/** What people put into a document, without its dates and its order. */
function workIn(doc: DiagramDocument, schema: Schema | null): object {
  return {
    name: doc.name,
    canvas: Object.fromEntries(Object.entries(doc.pages).map(([id, page]) => [id, { name: page.name, shapes: page.shapes }])),
    writing: Object.fromEntries(
      Object.entries(doc.richTextPages?.pages ?? {}).map(([id, page]) => [id, { name: page.name, text: reading(page.content, schema) }]),
    ),
    references: doc.references?.items ?? {},
    fields: doc.fields?.fields ?? {},
    notes: notesOf(doc),
  };
}

/** Both ways: something missing there may be what was deleted here. */
function isSameWork(a: DiagramDocument, b: DiagramDocument, schema: Schema | null): boolean {
  const here = workIn(a, schema);
  const there = workIn(b, schema);
  return isThere(here, there) && isThere(there, here);
}

/** Documents whose copy found no room, so that it's said once. */
const toldOfNoRoom = new Set<string>();

/**
 * Deal with a queued save of a document the workspace already has: its work is
 * kept as a personal copy, unless it's the same there. True when there's nothing
 * left to send. False when the workspace doesn't have the document, so the save
 * adds it. Throws when the workspace can't say, or refuses, or lists the
 * document and has lost its content.
 */
export async function keepQueuedWorkApart(queued: DiagramDocument): Promise<boolean> {
  const provider = getDocProvider();
  if (!provider) throw new Error('Not connected to host');
  const workspaceId = activeWorkspaceId();

  let there: DiagramDocument;
  try {
    const answer = await provider.getDocument(queued.id);
    there = 'document' in answer ? answer.document : answer;
  } catch (error) {
    const isMissing = error instanceof RelayError && error.status === 404;
    if (isMissing && !(await provider.listDocuments()).some(({ id }) => id === queued.id)) return false;
    throw error;
  }

  // The offline copy of the same save has the text of pages made offline, which
  // a queued body leaves out (`serializeDocForRest`).
  const cached = await RelayDocumentCache.get(workspaceId, queued.id).catch(() => null);
  const work = cached?.modifiedAt === queued.modifiedAt ? cached : queued;

  // The same id for the same save: another tab, or a start after the app was
  // closed midway, finds the copy made.
  const copyId = `${queued.id}-${queued.modifiedAt.toString(36)}`;
  // The prose chunk only when there is writing to compare: it is the editor's largest.
  const schema = hasWriting(work) || hasWriting(there) ? await ensureProseSchema() : null;
  if (!isSameWork(work, there, schema) && !loadDocumentFromStorage(copyId) && !getTrashItem(copyId)) {
    const { collectionId: _collection, ...copy } = asPersonalCopy(work);
    copy.id = copyId;
    copy.name = `${work.name} (my changes)`;
    await ensureDocBlobsLocal(copy).catch(() => false);
    try {
      usePersistenceStore.getState().adoptDocument(copy);
    } catch (error) {
      // The save stays queued, and is tried again.
      if (!toldOfNoRoom.has(copyId)) {
        toldOfNoRoom.add(copyId);
        useNotificationStore
          .getState()
          .error(`There’s no room on this device for your changes to “${work.name}”. Free some space, and DocuShark keeps them as a local document.`, { category: 'permanent' });
      }
      throw error;
    }
    useNotificationStore
      .getState()
      .info(
        `“${work.name}” may have changed in the workspace since your last edits here. Yours are in “${copy.name}”, a local document.`,
        { category: 'permanent', actionLabel: 'Open', onAction: () => void openDocumentById(copy.id) },
      );
  }

  // This device's copy is the workspace's again: its sync data first (DSK-318).
  // An open document's session sees to both.
  if (cached && !isCollabContentDoc(queued.id)) {
    const relayId = useConnectionStore.getState().host?.address ?? 'unknown';
    await prefetchYdoc(queued.id, { refresh: true })
      .then((result) => (result === 'failed' ? undefined : RelayDocumentCache.put(there, relayId, workspaceId)))
      .catch((error) => console.warn('[queuedSaves] the offline copy stays as it was:', error));
  }
  return true;
}
