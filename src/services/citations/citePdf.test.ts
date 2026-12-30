/** A source that's looked up goes into the document it was looked up for, or nowhere. */
import { beforeEach, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => ({ found: (): void => undefined }));
vi.mock('./ingest', async (original) => ({
  ...(await original<object>()),
  resolveDoi: () =>
    new Promise((resolve) => {
      lookup.found = () => resolve({ items: [{ id: '', type: 'article-journal', title: 'Tides', DOI: '10.1000/tides' }], report: { errors: [], warnings: [] } });
    }),
}));

/** A PDF that takes until this is called to be read. */
const reading = vi.hoisted(() => ({ done: (): void => undefined }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'none' },
  getDocument: () => ({
    promise: new Promise((resolve) => (reading.done = () => resolve({ numPages: 0, getMetadata: async () => ({ info: { doi: '10.1000/tides' } }) }))),
    destroy: async () => undefined,
  }),
}));

import { usePersistenceStore } from '../../store/persistenceStore';
import { useReferenceStore } from '../../store/referenceStore';
import { citeDoi, citePdf } from './citePdf';

beforeEach(() => {
  usePersistenceStore.getState().newDocument('Plan');
  usePersistenceStore.getState().saveDocument();
});
const unread = reading.done;
const sources = () => useReferenceStore.getState().itemOrder.length;

it('it’s added to the document that’s still open', async () => {
  const cited = citeDoi('10.1000/tides');
  lookup.found();
  expect([await cited, sources()]).toEqual(['added', 1]);
});

it('it isn’t added to another one', async () => {
  const cited = citeDoi('10.1000/tides');
  usePersistenceStore.getState().newDocument('Another');
  usePersistenceStore.getState().saveDocument();
  lookup.found();
  expect([await cited, sources()]).toEqual(['moved-on', 0]);
});

it('nor is a PDF’s, though it was still being read when somebody went on', async () => {
  const cited = citePdf({ arrayBuffer: async () => new ArrayBuffer(0) } as Blob);
  await vi.waitFor(() => expect(reading.done).not.toBe(unread));
  usePersistenceStore.getState().newDocument('Another');
  usePersistenceStore.getState().saveDocument();
  const lookedUp = lookup.found;
  reading.done();
  await vi.waitFor(() => expect(lookup.found).not.toBe(lookedUp));
  lookup.found();
  expect([(await cited).status, sources()]).toEqual(['moved-on', 0]);
});
