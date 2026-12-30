/**
 * Between a new document as it is on this device and its Y.Doc, while the
 * workspace doesn't have everything yet that was done in it (`store/beingMade.ts`).
 */
import { decodeStateVector, encodeStateVector } from 'yjs';
import type { CanvasPageList, ProsePageList, YjsDocument } from './YjsDocument';
import { prosePageMetaChanged, synthesizeProsePageMeta } from './proseInvariant';
import { proseHtml } from './proseHtml';
import { getProseSchema, hasProseSchema, proseJsonFromHtml } from './proseSchema';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { useDocumentStore } from '../store/documentStore';
import { useFieldStore } from '../store/fieldStore';
import { usePageStore } from '../store/pageStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import type { DiagramDocument, Page } from '../types/Document';
import { tagsEqual } from '../types/DocumentTags';

/** What's looked at here of a document: of its stored copy, or on the screen. */
export interface Here extends Pick<DiagramDocument, 'name' | 'pages' | 'pageOrder'> {
  tags?: string[] | undefined;
  richTextPages?: Pick<NonNullable<DiagramDocument['richTextPages']>, 'pages' | 'pageOrder'>;
  references?: Pick<NonNullable<DiagramDocument['references']>, 'items' | 'style'>;
  fields?: Pick<NonNullable<DiagramDocument['fields']>, 'fields'>;
  settings?: object;
}

/** The open document. Nothing changes by asking, as it would by saving it. */
export function onScreen(): Here {
  const { currentDocumentId, currentDocumentName, documents } = usePersistenceStore.getState();
  const { pages, pageOrder, activePageId } = usePageStore.getState();
  const shown = activePageId ? pages[activePageId] : undefined;
  const { shapes, shapeOrder } = useDocumentStore.getState();
  const { items, activeStyle } = useReferenceStore.getState();
  return {
    name: currentDocumentName,
    tags: currentDocumentId ? documents[currentDocumentId]?.tags : undefined,
    pages: shown ? { ...pages, [shown.id]: { ...shown, shapes, shapeOrder } } : pages,
    pageOrder,
    richTextPages: useRichTextPagesStore.getState(),
    references: { items, style: activeStyle },
    fields: useFieldStore.getState(),
    settings: useDocumentSettingsStore.getState().settings,
  };
}

/** Whether a Y.Doc has nothing at all in it, nor ever had. */
export const isUntouched = (yjsDoc: YjsDocument): boolean => decodeStateVector(encodeStateVector(yjsDoc.getDoc())).size === 0;

const metaOf = ({ id, name, createdAt, modifiedAt }: Page) => ({ id, name, createdAt, modifiedAt });
const hasText = (html: string) => html.replace(/<\/?p>/g, '').trim() !== '';

/**
 * Everything that's `here` goes into a Y.Doc that has nothing. Not without the
 * editor's schema if there's text in it: false then, and nothing has.
 */
export function fill(yjsDoc: YjsDocument, here: Here, blank: DiagramDocument): boolean {
  const { pages = {}, pageOrder = [] } = here.richTextPages ?? {};
  if (!hasProseSchema() && Object.values(pages).some(({ content }) => hasText(content))) return false;
  for (const id of here.pageOrder) {
    const page = here.pages[id];
    if (!page) continue;
    yjsDoc.setCanvasPage(metaOf(page));
    yjsDoc.seedPageShapes(id, Object.values(page.shapes), page.shapeOrder);
  }
  pageOrder.forEach((id, index) => {
    const page = pages[id];
    if (!page) return;
    yjsDoc.setProsePage(synthesizeProsePageMeta(page, index));
    if (hasText(page.content)) yjsDoc.setProse(id, proseJsonFromHtml(page.content));
  });
  // The blank one's pages come first, if the workspace has made those already.
  if (yjsDoc.getCanvasPageList().pageOrder.join() !== here.pageOrder.join()) yjsDoc.setCanvasPageOrder(here.pageOrder);
  if (yjsDoc.getProsePageList().pageOrder.join() !== pageOrder.join()) yjsDoc.setProsePageOrder(pageOrder);
  Object.values(here.references?.items ?? {}).forEach((item) => yjsDoc.setReference(item));
  Object.values(here.fields?.fields ?? {}).forEach((field) => yjsDoc.setField(field));
  Object.entries(here.settings ?? {}).forEach(([key, value]) => yjsDoc.setSetting(key, value));
  setDetails(yjsDoc, here, blank);
  if (styleOf(here.references) !== styleOf(blank.references)) yjsDoc.setReferenceStyle(styleOf(here.references));
  return true;
}

/** Whether a Y.Doc has neither shapes nor text, as what the workspace made of a blank one. Needs the editor's schema. */
export const hasNothing = (yjsDoc: YjsDocument): boolean =>
  !yjsDoc.hasAnyShapes() && yjsDoc.getProsePageList().pageOrder.every((id) => !hasText(proseHtml(yjsDoc, id, getProseSchema())));

/**
 * The writing pages here get the text that only the Y.Doc has as yet, as an
 * imported or duplicated page's is until an editor shows it. The stored copy is
 * what's left if the workspace doesn't take the document.
 */
export function takeText(yjsDoc: YjsDocument): void {
  if (!hasProseSchema()) return; // so nothing has been written
  const { pages, updatePageContent } = useRichTextPagesStore.getState();
  for (const [id, { content }] of Object.entries(pages)) {
    const text = proseHtml(yjsDoc, id, getProseSchema());
    if (text && text !== content) updatePageContent(id, text);
  }
}

/** Whether there's nothing in it that a Y.Doc made from it would have twice: no shapes, and no text. */
export const isBlank = ({ pages, richTextPages }: DiagramDocument): boolean =>
  Object.values(pages).every(({ shapeOrder }) => shapeOrder.length === 0) &&
  Object.values(richTextPages?.pages ?? {}).every(({ content }) => !hasText(content));

/** Its name and its tags, unless it has them already. */
export function setDetails(yjsDoc: YjsDocument, { name, tags }: Pick<Here, 'name' | 'tags'>, blank: DiagramDocument): void {
  const updatedAt = Date.now();
  if (name !== (yjsDoc.getName() ?? blank.name)) yjsDoc.setMetadata({ updatedAt, title: name });
  if (!tagsEqual(tags, yjsDoc.getTags())) yjsDoc.setMetadata({ updatedAt, tags: tags ?? [] });
}

/**
 * One that isn't open can be renamed and given tags in the list of documents, and
 * then only its stored copy has them. That's as new as the Y.Doc at least, unless
 * there was no room to store what was done last.
 *
 * The rest is in both, unless the app closed as soon as the blank one had merged,
 * before anything was written over it.
 */
export function takeDetails(yjsDoc: YjsDocument, stored: DiagramDocument, blank: DiagramDocument): void {
  const changedAt = yjsDoc.getDoc().getMap('metadata').get('updatedAt');
  if (typeof changedAt !== 'number' || changedAt <= stored.modifiedAt) setDetails(yjsDoc, stored, blank);
  if (hasPageTwice(yjsDoc, 'canvasPageOrder') || hasPageTwice(yjsDoc, 'prosePageOrder')) writeOver(yjsDoc, outlineHere(stored), outlineHere(blank));
}

const styleOf = (references: Here['references']) => references?.style ?? useReferenceStore.getInitialState().activeStyle;

/** What a new document has in common with the blank one, which the workspace has made its own of. */
export interface Outline {
  name: string | undefined;
  style: ReturnType<typeof styleOf>;
  canvas: CanvasPageList;
  prose: ProsePageList;
}

/** As a Y.Doc has it. */
export const outlineOf = (yjsDoc: YjsDocument): Outline => ({
  name: yjsDoc.getName(),
  style: styleOf(yjsDoc.getReferenceLibrary()),
  canvas: yjsDoc.getCanvasPageList(),
  prose: yjsDoc.getProsePageList(),
});

/** As it's on the screen, or stored. */
export function outlineHere({ name, references, pages, pageOrder, richTextPages = { pages: {}, pageOrder: [] } }: Here): Outline {
  const written = richTextPages.pageOrder.flatMap((id, index) => {
    const page = richTextPages.pages[id];
    return page ? [[id, synthesizeProsePageMeta(page, index)] as const] : [];
  });
  return {
    name,
    style: styleOf(references),
    canvas: { pages: Object.fromEntries(Object.values(pages).map((page) => [page.id, metaOf(page)])), pageOrder },
    prose: { pages: Object.fromEntries(written), pageOrder: richTextPages.pageOrder },
  };
}

/**
 * What the workspace made of `blank` has merged into the Y.Doc. The rest of what's
 * here it knows nothing of, but its name, its citation style, its pages and their
 * order are in both, and chance decides between two that never heard of each other.
 * Where that was for the blank one, what there was here before is written again, on top.
 *
 * Nothing else is. It can have got there before, without this device hearing of it,
 * and then somebody may have found the document, and changed what this device knew.
 */
export function writeOver(yjsDoc: YjsDocument, ours: Outline, blank: Outline): void {
  const merged = outlineOf(yjsDoc);
  if (ours.name && ours.name !== blank.name && merged.name === blank.name) yjsDoc.setMetadata({ updatedAt: Date.now(), title: ours.name });
  if (ours.style !== blank.style && merged.style === blank.style) yjsDoc.setReferenceStyle(ours.style);

  for (const [id, first] of Object.entries(blank.canvas.pages)) {
    const page = ours.canvas.pages[id];
    if (!page) yjsDoc.deleteCanvasPage(id);
    else if (page.name !== first.name && merged.canvas.pages[id]?.name === first.name) yjsDoc.setCanvasPage(page);
  }
  for (const [id, first] of Object.entries(blank.prose.pages)) {
    const page = ours.prose.pages[id];
    if (!page) yjsDoc.deleteProsePage(id);
    else if (prosePageMetaChanged(first, page) && merged.prose.pages[id]?.name === first.name) yjsDoc.setProsePage(page);
  }

  if (hasPageTwice(yjsDoc, 'canvasPageOrder')) yjsDoc.setCanvasPageOrder(inOrder(ours.canvas.pageOrder, yjsDoc.getCanvasPageList().pageOrder));
  if (hasPageTwice(yjsDoc, 'prosePageOrder')) yjsDoc.setProsePageOrder(inOrder(ours.prose.pageOrder, yjsDoc.getProsePageList().pageOrder));
}

/** Both brought the order of the blank one's pages, so a page is in it twice until it's written again. */
function hasPageTwice(yjsDoc: YjsDocument, order: 'canvasPageOrder' | 'prosePageOrder'): boolean {
  const ids = yjsDoc.getDoc().getArray<string>(order).toArray();
  return new Set(ids).size < ids.length;
}

/** As here, and then what somebody else added. */
const inOrder = (here: string[], all: string[]) => [...here, ...all.filter((id) => !here.includes(id))];
