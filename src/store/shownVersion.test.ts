import { beforeEach, expect, it } from 'vitest';
import type { DiagramDocument } from '../types/Document';
import { hasSameContent, isShownNowhereElse as isOnlyHere, LOOKED_FIRST, noteChangedFrom, noteStored, noteStoredElsewhere, showsStored, versionBefore } from './shownVersion';

const version = (modifiedAt: number, more: Partial<DiagramDocument> = {}): DiagramDocument => ({
  id: 'notes',
  name: 'Field notes',
  version: 1,
  createdAt: 1,
  modifiedAt,
  pages: { p1: { id: 'p1', name: 'Page 1', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 1 } },
  pageOrder: ['p1'],
  activePageId: 'p1',
  ...more,
});

const writing = (texts: Record<string, string>): NonNullable<DiagramDocument['richTextPages']> => ({
  pages: Object.fromEntries(Object.entries(texts).map(([id, content], order) => [id, { id, name: id, content, order, createdAt: 1, modifiedAt: 1 }])),
  pageOrder: Object.keys(texts),
  activePageId: 'w1',
});

/** The open page's text, as the document has it once more. */
const mirror = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

const isShownNowhereElse = (id = 'notes') => isOnlyHere(id);

const wasSavedElsewhere = (stored: DiagramDocument) => versionBefore(stored) !== null;

beforeEach(() => showsStored(version(1)));

it('knows a version that another tab saved, of the document shown here and of no other', () => {
  expect(wasSavedElsewhere(version(1))).toBe(false);
  expect(versionBefore(version(2))).toEqual(version(1));
  expect(wasSavedElsewhere(version(2, { id: 'another' }))).toBe(false);
});

it('compares no versions of a workspace’s document, but goes on from it once it’s a personal one', () => {
  showsStored(version(1, { isRelayDocument: true }));
  expect(wasSavedElsewhere(version(2, { isRelayDocument: true }))).toBe(false);
  noteStored(version(3));
  expect([wasSavedElsewhere(version(3)), wasSavedElsewhere(version(4))]).toEqual([false, true]);
});

it('goes along with what this tab stores of it, unless that was made to another tab’s version', () => {
  noteStored(version(5, { id: 'another' }));
  noteStored(version(2));
  expect(wasSavedElsewhere(version(2))).toBe(false);

  const changed = version(3);
  noteChangedFrom(changed, 2);
  noteStored(changed);
  expect(wasSavedElsewhere(version(3))).toBe(false);

  const theirs = version(9);
  noteChangedFrom(theirs, 8);
  noteStored(theirs);
  expect(wasSavedElsewhere(version(9))).toBe(true);
});

it('knows when an earlier DocuShark has stored over something that’s only here', () => {
  const stores = (more: Partial<DiagramDocument>, before = '') => noteStoredElsewhere(before + JSON.stringify(version(2, more)));
  stores({ name: 'Theirs' }, LOOKED_FIRST);
  noteStoredElsewhere(null);
  expect(isShownNowhereElse()).toBe(false);
  stores({ name: 'Theirs' });
  expect(isShownNowhereElse()).toBe(true);
  showsStored(version(3));
  expect(isShownNowhereElse()).toBe(false);

  // It has all of this one, so what it stores next was made from it.
  stores({});
  stores({ name: 'Theirs' });
  expect(isShownNowhereElse()).toBe(false);
  noteStored(version(4, { name: 'Ours' }));
  stores({ name: 'Theirs' });
  expect(isShownNowhereElse()).toBe(true);

  expect(isShownNowhereElse('another')).toBe(false);

  // Another one that's open by now, though this one was shown last.
  showsStored(version(5, { name: 'Ours' }));
  stores({ id: 'another', name: 'Theirs' });
  expect(isShownNowhereElse()).toBe(false);

  // A workspace's document is kept by the workspace.
  showsStored(version(1, { isRelayDocument: true }));
  stores({ name: 'Theirs', isRelayDocument: true });
  expect(isShownNowhereElse()).toBe(false);
});

it.each<[string, Partial<DiagramDocument>, boolean]>([
  ['its date', { modifiedAt: 7 }, true],
  ['the date of a page', { pages: { p1: { id: 'p1', name: 'Page 1', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 7 } } }, true],
  ['the page that’s open', { activePageId: 'p2' }, true],
  ['the writing page that’s open', { richTextPages: { pages: {}, pageOrder: [], activePageId: 'w2' } }, true],
  ['the board that’s open', { whiteboard: { boards: {}, boardOrder: [], activeBoardId: 'b2', isVisible: false } }, true],
  ['the list of its files', { blobReferences: ['f1'] }, true],
  ['its name', { name: 'Notes' }, false],
  ['its tags', { tags: ['sea'] }, false],
  ['the name of a page', { pages: { p1: { id: 'p1', name: 'Plan', shapes: {}, shapeOrder: [], createdAt: 1, modifiedAt: 1 } } }, false],
  ['a page', { pages: {} }, false],
  ['its writing', { richTextPages: { pages: {}, pageOrder: ['w1'], activePageId: null } }, false],
  ['a note', { whiteboard: { boards: {}, boardOrder: ['b1'], activeBoardId: null, isVisible: false } }, false],
])('two versions that differ only in %s: the same content? ', (_, more, isSame) => {
  const base = version(1, {
    richTextPages: { pages: {}, pageOrder: [], activePageId: null },
    whiteboard: { boards: {}, boardOrder: [], activeBoardId: null, isVisible: false },
  });
  expect(hasSameContent(base, { ...base, ...more })).toBe(isSame);
});

it.each<[string, Partial<DiagramDocument>, boolean]>([
  ['the copy of the page that’s open', { richTextContent: { content: mirror('Ropes'), version: 1 } }, true],
  ['the paragraph that an empty page gets once it’s opened', { richTextPages: writing({ w1: '<p>Tides</p>', w2: '<p></p>' }) }, true],
  ['the text of a page', { richTextPages: writing({ w1: '<p>Tides</p>', w2: '<p>Ropes</p>' }) }, false],
  ['its dictionary', { richTextContent: { content: mirror('Tides'), version: 1, customDictionary: ['kelp'] } }, false],
])('two versions whose writing differs only in %s: the same content? ', (_, more, isSame) => {
  const base = version(1, { richTextContent: { content: mirror('Tides'), version: 1 }, richTextPages: writing({ w1: '<p>Tides</p>', w2: '' }) });
  expect(hasSameContent(base, { ...base, ...more })).toBe(isSame);
});

it('a document from before there were writing pages has only the text of the one it shows', () => {
  const base = version(1, { richTextContent: { content: mirror('Tides'), version: 1 } });
  expect(hasSameContent(base, { ...base, richTextContent: { content: mirror('Ropes'), version: 1 } })).toBe(false);
});
