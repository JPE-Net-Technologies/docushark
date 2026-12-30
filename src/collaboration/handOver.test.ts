/** A stored document that goes into a Y.Doc, before or without an editor. */
import { afterEach, expect, it } from 'vitest';
import { savedDocument } from '../test/workspaceRelay';
import { YjsDocument } from './YjsDocument';
import { fill, hasNothing, isUntouched, outlineHere, takeDetails, writeOver } from './handOver';
import { __resetProseSchemaForTests, ensureProseSchema } from './proseSchema';

afterEach(__resetProseSchemaForTests);

it('goes in whole, or, while its text can’t be read for want of the editor’s schema, not at all', async () => {
  const stored = savedDocument(['mine'], ['Notes']);
  const yjsDoc = new YjsDocument();
  __resetProseSchemaForTests();
  expect([isUntouched(yjsDoc), fill(yjsDoc, stored, stored), isUntouched(yjsDoc)]).toEqual([true, false, true]);
  const drawing = savedDocument(['mine']);
  const other = new YjsDocument();
  expect([fill(other, drawing, drawing), isUntouched(other), other.getShapesForPage('p1').length]).toEqual([true, false, 1]);
  await ensureProseSchema();
  expect([fill(yjsDoc, stored, stored), isUntouched(yjsDoc)]).toEqual([true, false]);
  expect(JSON.stringify(yjsDoc.getProse('w1'))).toContain('Notes');
});

it('goes in after the blank one that the workspace made, with its pages in the order here', async () => {
  await ensureProseSchema();
  const [blank, stored] = [savedDocument([], ['']), savedDocument(['mine'], ['Notes'])];
  stored.pages['p2'] = { ...stored.pages['p1']!, id: 'p2', shapes: {}, shapeOrder: [] };
  stored.pageOrder = ['p2', 'p1'];
  stored.richTextPages!.pages['w2'] = { ...stored.richTextPages!.pages['w1']!, id: 'w2', content: '' };
  stored.richTextPages!.pageOrder = ['w2', 'w1'];
  const yjsDoc = new YjsDocument();
  fill(yjsDoc, blank, blank);
  expect([isUntouched(yjsDoc), hasNothing(yjsDoc)]).toEqual([false, true]);
  fill(yjsDoc, stored, blank);
  expect([hasNothing(yjsDoc), yjsDoc.getCanvasPageList().pageOrder, yjsDoc.getProsePageList().pageOrder]).toEqual([false, ['p2', 'p1'], ['w2', 'w1']]);
});

it('takes its citation style along, before anything is written over', () => {
  const blank = savedDocument([]);
  const yjsDoc = new YjsDocument();
  fill(yjsDoc, { ...blank, references: { items: {}, style: 'mla' } }, blank);
  expect(yjsDoc.getReferenceLibrary()?.style).toBe('mla');
});

it('has something once there’s text in it, or a shape', async () => {
  await ensureProseSchema();
  const has = (stored: ReturnType<typeof savedDocument>) => {
    const yjsDoc = new YjsDocument();
    fill(yjsDoc, stored, savedDocument([], ['']));
    return !hasNothing(yjsDoc);
  };
  expect([has(savedDocument([], [''])), has(savedDocument([], ['Notes'])), has(savedDocument(['mine'], ['']))]).toEqual([false, true, true]);
});

it('takes on the name and the tags of its stored copy, unless that’s the older one', () => {
  const blank = savedDocument([]);
  const stored = { ...blank, name: 'Harbour', tags: ['tides'], modifiedAt: 2000 };
  const after = (updatedAt?: number) => {
    const yjsDoc = new YjsDocument();
    fill(yjsDoc, { ...blank, name: 'Quay' }, blank);
    if (updatedAt) yjsDoc.setMetadata({ updatedAt });
    else yjsDoc.getDoc().getMap('metadata').delete('updatedAt');
    takeDetails(yjsDoc, stored, blank);
    return [yjsDoc.getName(), yjsDoc.getTags()];
  };
  expect([after(), after(1999), after(2000), after(2001)]).toEqual([['Harbour', ['tides']], ['Harbour', ['tides']], ['Harbour', ['tides']], ['Quay', undefined]]);
});

it('has the name that a page was given last, when the stored copy still has the one before', () => {
  const blank = savedDocument([]);
  const stored = { ...blank, pages: { p1: { ...blank.pages['p1']!, name: 'Depths' } } };
  const yjsDoc = new YjsDocument();
  fill(yjsDoc, blank, blank); // it was called Depths for a while
  takeDetails(yjsDoc, stored, blank);
  expect(yjsDoc.getCanvasPageList().pages['p1']!.name).toBe(blank.pages['p1']!.name);
});

it('keeps the order that somebody gave its pages, and has it as it was here once a page is in it twice', () => {
  const here = savedDocument([], ['']);
  here.pages['p2'] = { ...here.pages['p1']!, id: 'p2' };
  here.pageOrder = ['p1', 'p2'];
  here.richTextPages!.pages['w2'] = { ...here.richTextPages!.pages['w1']!, id: 'w2' };
  here.richTextPages!.pageOrder = ['w1', 'w2'];
  const yjsDoc = new YjsDocument();
  fill(yjsDoc, here, here);
  const ours = outlineHere(here);
  const orders = () => [yjsDoc.getCanvasPageList().pageOrder, yjsDoc.getProsePageList().pageOrder];
  yjsDoc.setCanvasPageOrder(['p2', 'p1']);
  yjsDoc.setProsePageOrder(['w2', 'w1']);
  writeOver(yjsDoc, ours, ours);
  expect(orders()).toEqual([['p2', 'p1'], ['w2', 'w1']]);
  yjsDoc.getDoc().getArray('canvasPageOrder').push(['p1']);
  yjsDoc.getDoc().getArray('prosePageOrder').push(['w1']);
  writeOver(yjsDoc, ours, ours);
  expect(orders()).toEqual([['p1', 'p2'], ['w1', 'w2']]);
});
