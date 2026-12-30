/**
 * Drawing in a workspace document before the relay has answered (DSK-318):
 * offline with a sign-in that's still valid, on a page that has no shapes yet,
 * or in the first moments after opening it. What was drawn then used to
 * disappear when the connection came back.
 *
 * The Y.Docs are real: this session's, and the relay's, which another person
 * edits too. Only the socket between them is left out.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Doc as YDoc, applyUpdate, encodeStateAsUpdate } from 'yjs';

vi.mock('./UnifiedSyncProvider', () => ({
  UnifiedSyncProvider: vi.fn(function () { return ({
    connect: vi.fn(), disconnect: vi.fn(), destroy: vi.fn(), joinDocument: vi.fn(), requestSync: vi.fn(),
    setLocalAwareness: vi.fn(), setLocalUser: vi.fn(), updateCursor: vi.fn(), updateSelection: vi.fn(),
    onAwarenessChange: () => () => {}, getAwareness: () => ({ setLocalState: vi.fn(), on: vi.fn(), off: vi.fn(), getStates: () => new Map() }),
  }); }),
}));
vi.mock('y-indexeddb', () => ({
  // Loaded when the test says so (`_setIdbSynced`).
  IndexeddbPersistence: vi.fn(function () { return ({ whenSynced: new Promise(() => {}), destroy: vi.fn() }); }),
}));
const getYdoc = vi.hoisted(() => vi.fn<(docId: string) => Promise<Uint8Array | null>>());
// What becomes of a refused document has tests with a relay to ask (`notLive.realProvider.test.tsx`).
vi.mock('./refusedDocument', () => ({ askAboutRefusal: vi.fn(async () => {}) }));
vi.mock('../store/relayDocumentStore', () => ({
  getDocProvider: () => ({ getYdoc }),
  useRelayDocumentStore: {
    getState: () => ({
      setHostConnected: vi.fn(), setError: vi.fn(), setAuthenticated: vi.fn(), handleDocumentEvent: vi.fn(),
      setProvider: vi.fn(), clearRelayDocuments: vi.fn(), relayDocuments: {},
    }),
    subscribe: () => () => {},
  },
}));
vi.mock('../store/persistenceStore', () => ({ applyRemoteDocumentName: vi.fn(), applyRemoteDocumentTags: vi.fn() }));

import type { Shape } from '../shapes/Shape';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useActiveDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { setMovingToTrash } from '../store/movingToTrash';
import { workspaceRecord } from '../test/openDocument';
import type { Permission } from '../types/DocumentRegistry';
import { handleRelayJoinError, useCollaborationStore } from './collaborationStore';
import { YjsDocument } from './YjsDocument';
import { useCollaborationSync } from './useCollaborationSync';
import { RELAY_WAIT_MS } from './useRelayOutOfReach';

const box = (id: string, extra: object = {}) =>
  ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, fill: '#111111', ...extra }) as unknown as Shape;

/** The relay's document: one diagram page, with these shapes. */
let relay: YDoc;
function relayHas(...shapes: Shape[]) {
  relay = new YDoc();
  relay.getMap('canvasPages').set('p1', { id: 'p1', name: 'Page 1', createdAt: 0, modifiedAt: 0 });
  relay.getArray('canvasPageOrder').push(['p1']);
  for (const shape of shapes) someoneDraws(shape);
}
function someoneDraws(shape: Shape) {
  relay.getMap('shapes:p1').set(shape.id, shape);
  if (!relay.getArray('shapeOrder:p1').toArray().includes(shape.id)) relay.getArray('shapeOrder:p1').push([shape.id]);
}

/** A second page in the saved document and in the relay's, with these shapes in each. */
function secondPage(saved: Shape[] = [], relayed: Shape[] = saved) {
  relay.getMap('canvasPages').set('p2', { id: 'p2', name: 'Page 2', createdAt: 0, modifiedAt: 0 });
  relay.getArray('canvasPageOrder').push(['p2']);
  for (const shape of relayed) relay.getMap('shapes:p2').set(shape.id, shape);
  if (relayed.length > 0) relay.getArray('shapeOrder:p2').push(relayed.map((shape) => shape.id));
  const shapes = Object.fromEntries(saved.map((shape) => [shape.id, shape]));
  usePageStore.setState((state) => ({
    pages: { ...state.pages, p2: { id: 'p2', name: 'Page 2', shapes, shapeOrder: Object.keys(shapes), createdAt: 0, modifiedAt: 0 } },
    pageOrder: ['p1', 'p2'],
  }));
}
const showPage = (id: string) => act(() => usePageStore.getState().setActivePage(id));

const collab = () => useCollaborationStore.getState();
const mine = () => collab().getYjsDocument()!.getDoc();
const canvas = () => useDocumentStore.getState();
const drawn = () => Object.keys(canvas().shapes).sort();
const status = (value: string) => act(() => useConnectionStore.setState({ status: value as never }));
/** Let what's under way finish, and this much time pass. */
const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** The relay's document as `GET /api/docs/:id/ydoc` sends it. */
const sidecar = () => {
  const update = encodeStateAsUpdate(relay);
  return new Uint8Array([0x44, 0x53, 0x4b, 0x59, 1, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, ...update]);
};

function startSession(token?: string, documentId = 'plan') {
  collab().startSession({
    serverUrl: 'ws://relay.example/ws', documentId, user: { id: 'u', name: 'U', color: '#fff' }, ...(token ? { token } : {}),
  });
  collab()._setIdbSynced(false); // without IndexedDB here, it counts as loaded at once
}

/** Open the document: the saved body is in view, and this device's sync data holds `room`. */
function open({ token, room, body, arrange }: { token?: string; room: YDoc | null; body: Shape[]; arrange?: () => void }) {
  const shapes = Object.fromEntries(body.map((shape) => [shape.id, shape]));
  act(() => {
    usePageStore.setState({
      pages: { p1: { id: 'p1', name: 'Page 1', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt: 0 } },
      pageOrder: ['p1'],
      activePageId: 'p1',
    });
    arrange?.();
    canvas().loadSnapshot({ shapes, shapeOrder: Object.keys(shapes), version: 1 });
    startSession(token);
  });
  renderHook(() => useCollaborationSync());
  act(() => {
    if (room) applyUpdate(mine(), encodeStateAsUpdate(room));
    collab()._setIdbSynced(true);
  });
}

/** The connection opens: each side gets what the other has. */
function relayAnswers() {
  status('authenticated');
  act(() => {
    applyUpdate(mine(), encodeStateAsUpdate(relay));
    collab()._markSyncedHandshake();
  });
  applyUpdate(relay, encodeStateAsUpdate(mine()));
}
const relayShapes = () => [...relay.getMap('shapes:p1').keys()].sort();

const online = vi.spyOn(navigator, 'onLine', 'get');

beforeEach(() => {
  vi.useFakeTimers();
  online.mockReturnValue(true);
  getYdoc.mockReset().mockResolvedValue(null);
  canvas().clear();
  usePendingSyncPages.setState({ pending: {} });
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  useConnectionStore.setState({ status: 'connecting' });
  useCollaborationStore.setState({ isActive: false, isSynced: false, syncEpoch: 0, isIdbSynced: false, config: null });
  relayHas(box('theirs'));
});
afterEach(async () => {
  act(() => collab().stopSession());
  collab()._markSyncedHandshake(); // a refusal outlasts its session, until something syncs
  vi.useRealTimers();
  await vi.dynamicImportSettled(); // the end of a session loads what it resets
});

describe('a workspace document opened while the relay is out of reach, with a sign-in', () => {
  it.each([
    ['the browser is offline', () => online.mockReturnValue(false), () => {}],
    ['the browser goes offline', () => {}, () => {
      online.mockReturnValue(false);
      act(() => void window.dispatchEvent(new Event('offline')));
    }],
    ['connecting fails', () => {}, () => status('error')],
    ["connecting failed before this device's sync data had loaded", () => status('error'), () => {}],
    ['nothing comes of connecting', () => {}, () => settle(RELAY_WAIT_MS)],
  ])('keeps what is drawn when %s', async (_, before, after) => {
    before();
    open({ token: 't', room: relay, body: [box('theirs')] });
    await after();
    await settle();
    act(() => canvas().addShape(box('mine')));
    expect(mine().getMap('shapes:p1').has('mine')).toBe(true); // kept on this device too

    someoneDraws(box('meanwhile'));
    relayAnswers();
    expect(drawn()).toEqual(['meanwhile', 'mine', 'theirs']);
    expect(relayShapes()).toEqual(['meanwhile', 'mine', 'theirs']);
  });

  it('shows the latest version when REST still answers, rather than what this device last had', async () => {
    open({ token: 't', room: relay, body: [box('theirs'), box('newer')] });
    someoneDraws(box('newer'));
    getYdoc.mockImplementation(async () => sidecar());
    for (const tried of ['error', 'connecting', 'error']) {
      status(tried);
      await settle();
    }
    expect(getYdoc).toHaveBeenCalledExactlyOnceWith('plan');
    expect(collab().isAdopted).toBe(true);
    expect(drawn()).toEqual(['newer', 'theirs']);
  });

  it('waits after all for a relay that answers while REST is asked', async () => {
    getYdoc.mockReturnValue(new Promise(() => {}));
    open({ token: 't', room: relay, body: [box('theirs'), box('newer, in the saved body')] });
    status('error');
    await settle(1_000);
    status('authenticated');
    await settle(5_000);
    expect(drawn()).toContain('newer, in the saved body');
    status('error'); // and gone again
    await settle(5_000);
    expect(collab().isAdopted).toBe(true);
  });

  it("doesn't wait long for REST, nor at all when offline", async () => {
    getYdoc.mockReturnValue(new Promise(() => {}));
    open({ token: 't', room: relay, body: [box('theirs')] });
    status('error');
    await settle(2_900);
    expect(collab().isAdopted).toBe(false);
    await settle(200);
    expect(collab().isAdopted).toBe(true);

    act(() => collab().stopSession());
    getYdoc.mockClear();
    status('connecting');
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs')] });
    expect(collab().isAdopted).toBe(true);
    expect(getYdoc).not.toHaveBeenCalled();
  });

  it("heals writing pages again once the relay's state has merged", () => {
    const heal = vi.spyOn(YjsDocument.prototype, 'healDoubledProse');
    const pages = { r1: { id: 'r1', name: 'Notes', content: '', order: 0, createdAt: 0, modifiedAt: 0 } };
    useRichTextPagesStore.setState({ pages, pageOrder: ['r1'], activePageId: 'r1' } as never);
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs')] });
    expect(heal).toHaveBeenCalledTimes(1);
    relayAnswers();
    expect(heal).toHaveBeenCalledTimes(2);
    // Not at a later reconnect, nor as pages made offline come and go: text repeated by then is meant.
    relayAnswers();
    act(() => usePendingSyncPages.getState().markPending('p1', 'plan'));
    act(() => usePendingSyncPages.getState().clearPending('p1'));
    expect(heal).toHaveBeenCalledTimes(2);
    heal.mockRestore();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null } as never);
  });

  it('keeps what an earlier build left only in the saved copy of a page made offline', () => {
    online.mockReturnValue(false);
    open({
      token: 't', room: relay, body: [box('theirs')],
      arrange: () => {
        const p2 = { id: 'p2', name: 'Page 2', shapes: { old: box('old') }, shapeOrder: ['old'], createdAt: 0, modifiedAt: 0 };
        usePageStore.setState((state) => ({ pages: { ...state.pages, p2 }, pageOrder: ['p1', 'p2'] }));
        usePendingSyncPages.getState().markPending('p2', 'plan');
      },
    });
    showPage('p2');
    expect(drawn()).toEqual(['old']);
    relayAnswers();
    expect(drawn()).toEqual(['old']);
    expect([...relay.getMap('shapes:p2').keys()]).toEqual(['old']);
  });

  it('keeps the last change on a page made offline, also one made after a save', () => {
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs')] });
    let page = '';
    act(() => {
      page = usePageStore.getState().createPage('Offline');
      usePendingSyncPages.getState().markPending(page, 'plan');
    });
    showPage(page);
    act(() => canvas().addShapes([box('a'), box('b')]));
    act(() => usePageStore.getState().syncCurrentPageFromDocument());
    act(() => {
      canvas().updateShape('a', { x: 5 });
      canvas().groupShapes(['a', 'b'], 'both');
    });
    relayAnswers();
    expect(canvas().shapes['a']).toMatchObject({ x: 5 });
    expect(relay.getMap(`shapes:${page}`).get('a')).toMatchObject({ x: 5 });
    expect(relay.getArray(`shapeOrder:${page}`).toArray()).toEqual(['both']);
  });

  it('a page made offline waits for the tab that has it, and one that this tab has is handed over', () => {
    usePendingSyncPages.setState({ pending: { p1: 'plan', 'made-in-another-tab': 'plan' } });
    open({ token: 't', room: relay, body: [box('theirs')] });
    relayAnswers();
    expect(usePendingSyncPages.getState().pending).toEqual({ 'made-in-another-tab': 'plan' });
  });

  it('is judged afresh for the next document', () => {
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs')] });
    expect(collab().isAdopted).toBe(true);
    act(() => collab().stopSession());
    online.mockReturnValue(true);
    open({ token: 't', room: relay, body: [box('theirs'), box('newer, in the saved body')] });
    expect(drawn()).toContain('newer, in the saved body');
  });

  it('keeps waiting for a relay that has answered', async () => {
    open({ token: 't', room: relay, body: [box('theirs'), box('newer, in the saved body')] });
    status('authenticated');
    await settle(RELAY_WAIT_MS * 2);
    expect(drawn()).toContain('newer, in the saved body'); // not replaced by this device's older data
    expect(collab().isAdopted).toBe(false);
  });

  it("leaves a document alone that the relay doesn't have: it's saved another way", () => {
    const open2 = () => open({ token: 't', room: relay, body: [box('theirs'), box('saved')] });
    open2();
    act(() => handleRelayJoinError('ERR_UNKNOWN_DOC: plan', 'plan'));
    useDocumentRegistry.setState({ entries: {} }); // the registry's own mark doesn't last
    online.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(drawn()).toEqual(['saved', 'theirs']);
    expect(collab().isAdopted).toBe(false);

    act(() => collab()._markSyncedHandshake()); // it has it now
    act(() => collab().stopSession());
    open2();
    expect(collab().isAdopted).toBe(true);
  });
});

describe('a page without shapes, offline', () => {
  beforeEach(() => relayHas());

  it.each([['signed out', undefined], ['signed in', 't']])('keeps the first ones drawn on it, %s', (_, token) => {
    online.mockReturnValue(false);
    open({ ...(token ? { token } : {}), room: relay, body: [] });
    act(() => canvas().addShape(box('mine')));
    expect(mine().getMap('shapes:p1').has('mine')).toBe(true); // also if the app closes now
    relayAnswers();
    expect(drawn()).toEqual(['mine']);
    expect(relayShapes()).toEqual(['mine']);
  });

  it('stays as it was saved when the saved document has shapes this device has no sync data for', async () => {
    open({ token: 't', room: relay, body: [box('saved')] });
    act(() => canvas().updateShape('saved', { x: 5 }));
    status('error');
    await settle();
    expect(drawn()).toEqual(['saved']);
    expect(collab().isAdopted).toBe(false);
  });

  it.each([
    ['another page has some of those', () => secondPage([box('a')], [])],
    ['the page was made offline', () => usePendingSyncPages.getState().markPending('p1', 'plan')],
  ])('waits for the relay when %s', (_, arrange) => {
    online.mockReturnValue(false);
    open({ room: relay, body: [], arrange });
    expect(collab().isAdopted).toBe(false);
  });

  it('keeps what was drawn before the connection failed', async () => {
    open({ token: 't', room: relay, body: [], arrange: () => secondPage() });
    act(() => canvas().addShape(box('first')));
    showPage('p2');
    act(() => canvas().addShape(box('second')));
    status('error');
    await settle();
    expect(mine().getMap('shapes:p1').has('first')).toBe(true);
    expect(mine().getMap('shapes:p2').has('second')).toBe(true);
    relayAnswers();
    expect(drawn()).toEqual(['second']);
    expect(relayShapes()).toEqual(['first']);
  });

  it("isn't taken for known when this device has never had the document", () => {
    online.mockReturnValue(false);
    open({ room: null, body: [] });
    expect(collab().isAdopted).toBe(false);
  });
});

describe('what is drawn before the relay answers', () => {
  const opened = () => open({ token: 't', room: null, body: [box('theirs'), box('gone')] });

  it('is there after, with what changed on a shape, and not the rest of it', () => {
    opened();
    act(() => {
      canvas().addShape(box('mine'));
      canvas().updateShape('mine', { x: 5 });
      canvas().updateShape('theirs', { x: 50 });
      canvas().updateShape('theirs', { y: 60 });
      canvas().updateShape('gone', { x: 1 });
    });
    someoneDraws(box('theirs', { fill: '#ff0000' }));
    relayAnswers();
    expect(drawn()).toEqual(['mine', 'theirs']); // `gone` was deleted by someone else
    expect(canvas().shapes['mine']).toMatchObject({ x: 5 });
    expect(canvas().shapes['theirs']).toMatchObject({ x: 50, y: 60, fill: '#ff0000' });
    expect(relay.getMap('shapes:p1').get('theirs')).toMatchObject({ x: 50, y: 60, fill: '#ff0000' });
    expect(relayShapes()).toEqual(['mine', 'theirs']);
  });

  it('includes a connector, which the engine changes as it is drawn', () => {
    const link = (id: string, extra: object = {}) => box(id, { type: 'connector', startShapeId: 'theirs', endShapeId: null, x2: 9, y2: 9, waypoints: [], ...extra });
    // The engine hears of a change before the sync does, and routes connectors at once.
    const stopEngine = useDocumentStore.subscribe(({ shapes }) => {
      for (const shape of Object.values(shapes) as Array<{ id: string; type: string; waypoints?: unknown[] }>) {
        if (shape.type === 'connector' && shape.waypoints?.length === 0) canvas().updateShape(shape.id, { x: 1, waypoints: [{ x: 1, y: 1 }] } as never);
      }
    });
    open({ token: 't', room: null, body: [box('theirs'), link('old', { waypoints: [{ x: 0, y: 0 }] })] });
    someoneDraws(link('old', { x: 7, waypoints: [{ x: 7, y: 7 }] }));
    act(() => canvas().addShape(link('mine')));
    act(() => canvas().updateShape('old', { x: 3, x2: 30, stroke: '#ff0000', waypoints: [{ x: 3, y: 3 }] } as never));
    relayAnswers();
    stopEngine();
    expect(drawn()).toEqual(['mine', 'old', 'theirs']);
    // What the engine worked out from the older canvas stays behind: where an end meets its shape, and the bends.
    expect(canvas().shapes['old']).toMatchObject({ stroke: '#ff0000', x2: 30, x: 7, waypoints: [{ x: 7, y: 7 }] });
  });

  it("isn't added twice when the relay has it by then", () => {
    opened();
    act(() => canvas().addShape(box('mine')));
    someoneDraws(box('mine'));
    relayAnswers();
    expect([...canvas().shapeOrder].sort()).toEqual(['mine', 'theirs']);
  });

  it('is there after a fresh copy of the document replaced the canvas', () => {
    opened();
    act(() => {
      canvas().addShape(box('mine'));
      canvas().updateShape('theirs', { x: 50 });
    });
    act(() => canvas().loadSnapshot({ shapes: { theirs: box('theirs') }, shapeOrder: ['theirs'], version: 1 }));
    relayAnswers();
    expect(drawn()).toEqual(['mine', 'theirs']);
    expect(canvas().shapes['theirs']).toMatchObject({ x: 50 });
  });

  it("doesn't include a change that was taken back", () => {
    open({ token: 't', room: null, body: [box('theirs', { points: [1] })] });
    act(() => {
      canvas().updateShape('theirs', { x: 50 });
      canvas().replaceShape(box('theirs', { points: [1] }));
    });
    someoneDraws(box('theirs', { x: 7, points: [2] }));
    relayAnswers();
    expect(canvas().shapes['theirs']).toMatchObject({ x: 7, points: [2] });
  });

  it('is kept through signing in, and made only once', () => {
    open({ room: null, body: [box('theirs')] });
    act(() => {
      canvas().addShape(box('mine'));
      canvas().updateShape('theirs', { x: 50 });
    });
    const next = () => act(() => startSession('t'));
    next();
    act(() => collab()._setIdbSynced(true));
    relayAnswers();
    expect(drawn()).toEqual(['mine', 'theirs']);
    expect(relay.getMap('shapes:p1').get('theirs')).toMatchObject({ x: 50 });

    someoneDraws(box('theirs', { x: 99 }));
    next();
    act(() => collab()._setIdbSynced(true));
    relayAnswers();
    expect(canvas().shapes['theirs']).toMatchObject({ x: 99 });
  });

  it('never includes a deletion, so a canvas cleared by mistake deletes nothing', () => {
    opened();
    act(() => {
      canvas().addShape(box('mine'));
      canvas().deleteShapes(['mine', 'theirs', 'gone']);
    });
    relayAnswers();
    expect(drawn()).toEqual(['theirs']);
    expect(relayShapes()).toEqual(['theirs']);
  });

  it('stays on the page it was drawn on', () => {
    open({ token: 't', room: null, body: [box('theirs'), box('gone')], arrange: () => secondPage([box('other')]) });
    act(() => {
      canvas().addShape(box('mine'));
      canvas().updateShape('theirs', { x: 50 });
      canvas().updateShape('gone', { x: 1 });
    });
    showPage('p2');
    expect(drawn()).toEqual(['other']); // the saved page, not the one before it
    someoneDraws(box('theirs', { fill: '#ff0000' }));
    relayAnswers();
    expect(drawn()).toEqual(['other']);
    expect(relayShapes()).toEqual(['mine', 'theirs']);
    expect(relay.getMap('shapes:p1').get('theirs')).toMatchObject({ x: 50, fill: '#ff0000' });
    expect(relay.getArray('shapeOrder:p1').toArray()).toEqual(['theirs', 'mine']);
  });

  it('goes with its page when someone has deleted that', () => {
    open({ token: 't', room: null, body: [box('theirs')], arrange: () => secondPage() });
    showPage('p2');
    act(() => canvas().addShape(box('mine')));
    showPage('p1');
    relay.getMap('canvasPages').delete('p2');
    relay.getArray('canvasPageOrder').delete(1);
    relayAnswers();
    expect(relay.getMap('shapes:p2').size).toBe(0);
  });

  it('keeps a group together, and draws its shapes once', () => {
    const group = (id: string, childIds: string[]) => box(id, { type: 'group', childIds });
    open({
      token: 't', room: null, body: [box('theirs'), box('other')],
      arrange: () => secondPage([group('old', [])]),
    });
    someoneDraws(box('other'));
    act(() => {
      canvas().addPastedShapes([box('a'), box('b'), group('mine', ['a', 'b'])], ['mine']);
      canvas().groupShapes(['theirs', 'other'], 'ours');
    });
    showPage('p2');
    act(() => {
      canvas().addPastedShapes([box('c'), box('d'), group('new', ['c'])], ['new', 'd']);
      canvas().updateShape('old', { childIds: ['d'] } as never);
    });
    showPage('p1');
    relayAnswers();
    expect(canvas().shapeOrder).toEqual(['mine', 'ours']);
    expect(relay.getArray('shapeOrder:p1').toArray()).toEqual(['mine', 'ours']);
    expect(relay.getArray('shapeOrder:p2').toArray()).toEqual(['old', 'new']);
  });

  it.each([
    ['closed', () => collab().stopSession()],
    ['left for another', () => startSession('t', 'another')],
  ])('stays with a document that was %s', (_, leave) => {
    opened();
    act(() => canvas().addShape(box('mine')));
    act(leave);
    act(() => startSession('t', 'another'));
    act(() => collab()._setIdbSynced(true));
    relayAnswers();
    expect(drawn()).toEqual(['theirs']);
  });
});

/** The document that's open, as the registry has it: a workspace document this person holds `permission` on. */
function inWorkspace(permission: Permission = 'owner', id = 'plan') {
  const record = { ...workspaceRecord(permission, id), relayId: 'relay.example' };
  useDocumentRegistry.setState((state) => ({
    entries: { ...state.entries, [id]: { record, isLoading: false } },
    activeDocumentId: id,
  }));
}
const refusedAsUnknown = () => {
  status('authenticated');
  act(() => handleRelayJoinError('ERR_UNKNOWN_DOC: plan', 'plan'));
};
const goOffline = () => {
  online.mockReturnValue(false);
  act(() => void window.dispatchEvent(new Event('offline')));
};

describe("a workspace document that can't go live, with no sync data on this device", () => {
  // What's changed in it then never reaches the document: the next copy from
  // the workspace replaced it, without a word.
  beforeEach(() => inWorkspace());
  const opened = (token: string | null = 't') => open({ ...(token ? { token } : {}), room: null, body: [box('theirs')] });

  it.each([
    ['the browser goes offline', goOffline],
    ['connecting fails, or the connection is refused', () => status('error')],
    ['the connection drops before the document has come', () => {
      status('authenticated');
      status('disconnected');
    }],
    ['nothing comes of connecting', () => settle(RELAY_WAIT_MS)],
    ['the relay refuses the document', refusedAsUnknown],
  ])('is drawn on while it opens, and takes no edits once %s, until it goes live', async (_, fails) => {
    opened();
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => canvas().addShape(box('early')));

    await fails();
    await settle();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    expect(drawn()).toEqual(['early', 'theirs']); // still on screen

    relayAnswers();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(drawn()).toEqual(['early', 'theirs']);
    expect(relayShapes()).toEqual(['early', 'theirs']);
  });

  it.each([
    ['offline, signed in', 't', false],
    ['offline, signed out', null, false],
    ['online, signed out', null, true],
  ])('takes none from the start %s', (_, token, isOnline) => {
    online.mockReturnValue(isOnline);
    opened(token);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it.each(['error', 'disconnected'])('says so at once if the attempt had failed (%s) before this device was looked at', async (failed) => {
    open({ token: 't', room: null, body: [box('theirs')], arrange: () => useConnectionStore.setState({ status: failed as never }) });
    await settle();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it('takes none when it was only just made, and has nothing in it', async () => {
    relayHas();
    open({ token: 't', room: null, body: [] });
    refusedAsUnknown();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    relayAnswers();
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it('goes on saying so through each new attempt to connect, and when it is refused again', async () => {
    opened();
    refusedAsUnknown();
    for (const tried of ['disconnected', 'connecting', 'authenticating', 'error', 'connecting']) {
      status(tried);
      await settle();
      expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    }
    refusedAsUnknown();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it('is asked for again when it is opened again: a refusal is about one session', () => {
    opened();
    refusedAsUnknown();
    act(() => startSession('t'));
    act(() => collab()._setIdbSynced(true));
    expect(activeDocReadOnlyReason()).toBeNull();
    refusedAsUnknown();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  it('says so again after signing out, and stops at once on signing in', () => {
    opened(null);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    act(() => startSession('t'));
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => collab()._setIdbSynced(true));
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => canvas().addShape(box('early')));

    act(() => collab().signOut());
    expect(collab().isActive).toBe(false);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    act(() => startSession('t'));
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => collab()._setIdbSynced(true));
    relayAnswers();
    expect(drawn()).toEqual(['early', 'theirs']); // and what was drawn is still there
    expect(relayShapes()).toEqual(['early', 'theirs']);
  });

  // A page made offline is in the sync data of a document that this device never had live, and nothing else is.
  it.each([
    ['is only in the saved copy', 0, () => null],
    ['is all there is in the sync data', 1, () => {
      const room = new YDoc();
      room.getMap('shapes:p2').set('made', box('made'));
      room.getArray('shapeOrder:p2').push(['made']);
      return room;
    }],
  ])('keeps its other pages in view, and as they are, when a page made offline %s', (_, inSyncData, room) => {
    online.mockReturnValue(false);
    open({
      token: 't', room: room(), body: [box('theirs')],
      arrange: () => {
        const p2 = { id: 'p2', name: 'Page 2', shapes: { made: box('made') }, shapeOrder: ['made'], createdAt: 0, modifiedAt: 0 };
        usePageStore.setState((state) => ({ pages: { ...state.pages, p2 }, pageOrder: ['p1', 'p2'] }));
        usePendingSyncPages.getState().markPending('p2', 'plan');
      },
    });
    expect(drawn()).toEqual(['theirs']);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    // Put there before the rest, it would stay as it is now, whatever is changed on it until then.
    expect(mine().getMap('shapes:p2').size).toBe(inSyncData);
    showPage('p2');
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => canvas().addShape(box('since')));
    expect(drawn()).toEqual(['made', 'since']);

    showPage('p1');
    relayAnswers();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(relayShapes()).toEqual(['theirs']);
    expect([...relay.getMap('shapes:p2').keys()].sort()).toEqual(['made', 'since']);
  });

  it('says nothing about another document', () => {
    online.mockReturnValue(false);
    opened();
    inWorkspace('owner', 'another');
    expect(activeDocReadOnlyReason()).toBeNull(); // open, its session not yet started
    online.mockReturnValue(true);
    act(() => startSession('t', 'another'));
    inWorkspace();
    expect(activeDocReadOnlyReason()).toBeNull(); // its own session has ended
  });

  it('leaves a personal document alone, whatever its id', () => {
    online.mockReturnValue(false);
    opened();
    useDocumentRegistry.getState().registerLocal({ id: 'plan', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 });
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it("keeps a viewer's document view only, and moving to Trash comes first", () => {
    online.mockReturnValue(false);
    inWorkspace('viewer');
    opened();
    expect(activeDocReadOnlyReason()).toBe('view-only');
    inWorkspace();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    setMovingToTrash('plan', true);
    expect(activeDocReadOnlyReason()).toBe('moving-to-trash');
    setMovingToTrash('plan', false);
  });
});

describe('a workspace document that can be edited', () => {
  beforeEach(() => inWorkspace());

  /** Every answer the gate gives a component from here on. */
  function answers(): Array<string | null> {
    const given: Array<string | null> = [];
    renderHook(() => given.push(useActiveDocReadOnlyReason()));
    return given;
  }

  it.each([
    ['with sync data here', () => relay],
    ['with none', () => null],
  ])('is never said to be anything else while it opens, %s', async (_, room) => {
    const given = answers();
    status('connecting');
    open({ token: 't', room: room(), body: [box('theirs')] });
    status('authenticating');
    await settle(1_000);
    relayAnswers();
    await settle(RELAY_WAIT_MS);
    expect(new Set(given)).toEqual(new Set([null]));
  });

  it.each([
    ['offline, signed in', 't', () => online.mockReturnValue(false)],
    ['offline, signed out', undefined, () => online.mockReturnValue(false)],
    ['online, signed out', undefined, () => {}],
  ])('with sync data here, it is too %s', (_, token, arrange) => {
    const given = answers();
    arrange();
    open({ ...(token ? { token } : {}), room: relay, body: [box('theirs')] });
    expect(collab().isAdopted).toBe(true);
    expect(new Set(given)).toEqual(new Set([null]));
  });

  it('still is when it was live and the connection is lost, or refused later', async () => {
    open({ token: 't', room: null, body: [box('theirs')] });
    relayAnswers();
    status('disconnected');
    goOffline();
    await settle(RELAY_WAIT_MS);
    expect(activeDocReadOnlyReason()).toBeNull();
    refusedAsUnknown();
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it('is on a page made offline, which keeps what is drawn on it, and on the others from there', () => {
    relayHas(); // no shapes anywhere: only then does it wait for the relay
    online.mockReturnValue(false);
    open({
      token: 't', room: relay, body: [],
      arrange: () => {
        const p2 = { id: 'p2', name: 'Page 2', shapes: {}, shapeOrder: [], createdAt: 0, modifiedAt: 0 };
        usePageStore.setState((state) => ({ pages: { ...state.pages, p2 }, pageOrder: ['p1', 'p2'], activePageId: 'p2' }));
        usePendingSyncPages.getState().markPending('p2', 'plan');
      },
    });
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => canvas().addShape(box('on the new page')));
    showPage('p1');
    expect(activeDocReadOnlyReason()).toBeNull();
    act(() => canvas().addShape(box('on the first page')));
    // In the sync data already, so a restart keeps both.
    expect([...mine().getMap('shapes:p1').keys()]).toEqual(['on the first page']);
    expect([...mine().getMap('shapes:p2').keys()]).toEqual(['on the new page']);
    relayAnswers();
    expect(relayShapes()).toEqual(['on the first page']);
    expect([...relay.getMap('shapes:p2').keys()]).toEqual(['on the new page']);
  });
});
