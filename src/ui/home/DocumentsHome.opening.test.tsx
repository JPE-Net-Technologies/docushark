/** Of the documents that somebody clicks, the last one opens, whatever happens meanwhile, and only then does the list close. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    readonly whenSynced = Promise.resolve();
    async destroy() {}
  },
}));
// What takes the most space in the workspace, by name.
vi.mock('../settings/StorageSettings', () => ({
  StorageSettings: ({ onOpenDocument }: { onOpenDocument: (id: string) => void }) => <button onClick={() => onOpenDocument('tides')}>Largest: Tide tables</button>,
}));
vi.mock('../../collaboration/syncRoom', async (original) => ({ ...(await original<object>()), clearRoomIf: async () => true }));

import { webClient } from '../../api/webClient';
import { openDocumentById, openRestoredDocument } from '../../services/openDocument';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { usePersistenceStore } from '../../store/persistenceStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { closeApp, drawn, notices, openSaved, relay, savedDocument, settle, startApp, tellEverybody } from '../../test/workspaceRelay';
import { DocumentsHome } from './DocumentsHome';

/** What each request for a document waits for: its answer, or an error. */
let asked: Array<{ id: string; answer: (status?: number) => void }>;
/** What was open each time the list closed. */
let closedOn: Array<string | null>;
const open = () => usePersistenceStore.getState().currentDocumentId;
const answer = async (n: number, status?: number) => {
  asked[n]!.answer(status);
  await settle();
};
const click = async (name: string) => {
  fireEvent.click(screen.getAllByText(name)[0]!);
  await settle(150);
};

beforeEach(async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.spyOn(webClient, 'revokeShareLink').mockResolvedValue(undefined as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await startApp();
  // “Continue working” is only there above a longer list.
  for (const [id, name] of [['tides', 'Tide tables'], ['chart', 'Sea chart'], ['log-1', 'Log 1'], ['log-2', 'Log 2'], ['log-3', 'Log 3']] as const) {
    relay.docs.set(id, { live: null, body: { ...savedDocument([`in-${id}`], [], id), name }, permission: 'owner', version: 1, modifiedAt: 1 });
  }
  await openSaved({ body: { ...savedDocument(['in-plan'], [], 'plan'), name: 'Harbour plan' } });
  await settle(1000);
  [asked, closedOn] = [[], []];
  relay.rest = (path, method) => {
    const id = path.replace('/api/docs/', '');
    if (method !== 'GET' || !['tides', 'chart', 'plan'].includes(id)) return undefined;
    return new Promise((resolve) => asked.push({ id, answer: resolve }));
  };
});
afterEach(async () => {
  cleanup();
  closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const showList = () => render(<DocumentsHome onLeaveToEditor={() => closedOn.push(open())} />);

it('the list stays until the document that was clicked is there', async () => {
  showList();
  await click('Tide tables');
  expect([open(), closedOn]).toEqual(['plan', []]);
  await answer(0);
  expect([open(), drawn(), closedOn]).toEqual(['tides', ['in-tides'], ['tides']]);
});

it('a second click on it doesn’t close the list on the one that was open, and the first answer opens it', async () => {
  showList();
  await click('Tide tables');
  await click('Tide tables');
  await answer(0);
  expect([open(), new Set(closedOn)]).toEqual(['tides', new Set(['tides'])]);
  await answer(1, 500);
  expect([open(), notices()]).toEqual(['tides', []]);
});

it('a second click still opens it when the first request fails, and that’s only said if both do', async () => {
  showList();
  await click('Tide tables');
  await click('Tide tables');
  await answer(0, 500);
  expect([open(), closedOn, notices()]).toEqual(['plan', [], []]);
  await answer(1);
  expect([open(), new Set(closedOn), notices()]).toEqual(['tides', new Set(['tides']), []]);
});

it.each([
  ['“Continue working”', () => screen.getAllByText('Tide tables').find((name) => name.closest('.dh-rcard'))!],
  ['the list', () => screen.getAllByText('Tide tables').find((name) => !name.closest('.dh-rcard'))!],
  ['Storage', () => {
    if (!screen.queryByText('Largest: Tide tables')) fireEvent.click(screen.getByTitle('Manage storage'));
    return screen.getByText('Largest: Tide tables');
  }],
])('one that can’t be opened from %s leaves that open and says why, and can be clicked again', async (_, place) => {
  showList();
  const press = async () => {
    fireEvent.click(place());
    await settle(150);
  };
  await press();
  await answer(0, 500);
  expect([open(), closedOn, notices()]).toEqual(['plan', [], ['Couldn’t open this document. Check your connection and try again.']]);
  await press();
  await answer(1);
  expect([open(), closedOn]).toEqual(['tides', ['tides']]);
});

it('another one that’s clicked meanwhile opens in its stead', async () => {
  showList();
  await click('Tide tables');
  await click('Sea chart');
  await answer(0);
  expect([open(), closedOn]).toEqual(['plan', []]);
  await answer(1);
  expect([open(), closedOn, notices()]).toEqual(['chart', ['chart'], []]);
});

it.each([
  ['the open one is moved to Trash', () => void useRelayDocumentStore.getState().trashRelayDocument('plan')],
  ['somebody deletes the open one', () => tellEverybody({ eventType: 'deleted', docId: 'plan', userId: 'you' })],
])('it opens though %s meanwhile', async (_, meanwhile) => {
  showList();
  await click('Tide tables');
  await act(async () => meanwhile());
  await settle();
  expect(open()).toBe(null);
  await answer(asked.findIndex(({ id }) => id === 'tides'));
  expect([open(), closedOn]).toEqual(['tides', ['tides']]);
});

describe.each([['its answer comes', undefined], ['its request fails', 500]])('%s', (_, status) => {
  it.each([
    ['a new one is begun', () => usePersistenceStore.getState().newDocument('Log')],
    ['one is imported', () => void usePersistenceStore.getState().importJSON(JSON.stringify(savedDocument(['imported'])))],
    ['the open one is chosen', () => void openDocumentById('plan')],
    ['a personal one is opened', () => {
      localStorage.setItem('docushark-doc-mine', JSON.stringify(savedDocument(['mine'], [], 'mine')));
      useDocumentRegistry.getState().registerLocal({ id: 'mine', name: 'Mine', pageCount: 1, createdAt: 1, modifiedAt: 1 });
      void openDocumentById('mine');
    }],
  ])('after %s: what’s open stays, and nothing is said about the other', async (_, goOn) => {
    const opened = openDocumentById('tides');
    await settle(50);
    act(goOn);
    const now = open();
    await answer(0, status);
    expect([await opened, open(), notices().filter((notice) => notice.startsWith('Couldn’t'))]).toEqual([false, now, []]);
  });
});

it('a restored version is loaded where it’s open, also when another one was clicked, and not over that one', async () => {
  useRelayDocumentStore.setState({ documentCache: {} });
  useDocumentRegistry.getState().invalidateContent('plan');
  const restored = openRestoredDocument('plan', { inPlace: true });
  await settle(50);
  const clicked = openDocumentById('tides');
  await settle(50);
  const load = vi.spyOn(usePersistenceStore.getState(), 'loadRemoteDocument').mockClear();
  await answer(asked.findIndex(({ id }) => id === 'plan'));
  await restored;
  expect(load.mock.calls.map(([{ id }]) => id)).toEqual(['plan']);
  await answer(asked.findIndex(({ id }) => id === 'tides'));
  expect([await clicked, open()]).toEqual([true, 'tides']);

  useRelayDocumentStore.setState({ documentCache: {} });
  useDocumentRegistry.getState().invalidateContent('tides');
  const again = openRestoredDocument('tides', { inPlace: true });
  await settle(50);
  act(() => usePersistenceStore.getState().newDocument('Log'));
  await answer(asked.length - 1);
  await again;
  expect([open(), notices()]).toEqual([null, []]);
});

it('a copy that was restored, and is clicked meanwhile, is loaded once', async () => {
  const load = vi.spyOn(usePersistenceStore.getState(), 'loadRemoteDocument').mockClear();
  const [restored, clicked] = [openRestoredDocument('chart', { inPlace: false }), openDocumentById('chart')];
  await settle(50);
  await answer(0);
  await answer(1);
  await restored;
  expect([await clicked, open(), load.mock.calls.length]).toEqual([true, 'chart', 1]);
});

it('nor does a copy that was restored open once somebody has gone on', async () => {
  const showDocuments = vi.fn();
  for (const status of [500, undefined]) {
    const restored = openRestoredDocument('chart', { inPlace: false }, showDocuments);
    await settle(50);
    act(() => usePersistenceStore.getState().newDocument('Log'));
    await answer(asked.length - 1, status);
    await restored;
  }
  expect([open(), notices(), showDocuments.mock.calls]).toEqual([null, [], []]);
});
