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
  UnifiedSyncProvider: vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), destroy: vi.fn(), joinDocument: vi.fn(), requestSync: vi.fn(),
    setLocalAwareness: vi.fn(), setLocalUser: vi.fn(), updateCursor: vi.fn(), updateSelection: vi.fn(),
    onAwarenessChange: () => () => {}, getAwareness: () => ({ setLocalState: vi.fn(), on: vi.fn(), off: vi.fn(), getStates: () => new Map() }),
  })),
}));
vi.mock('y-indexeddb', () => ({
  // Loaded when the test says so (`_setIdbSynced`).
  IndexeddbPersistence: vi.fn(() => ({ whenSynced: new Promise(() => {}), destroy: vi.fn() })),
}));
vi.mock('../store/relayDocumentStore', () => ({
  useRelayDocumentStore: {
    getState: () => ({
      setHostConnected: vi.fn(), setError: vi.fn(), setAuthenticated: vi.fn(), handleDocumentEvent: vi.fn(),
      setProvider: vi.fn(), clearRelayDocuments: vi.fn(),
    }),
  },
}));
vi.mock('../store/persistenceStore', () => ({ applyRemoteDocumentName: vi.fn(), applyRemoteDocumentTags: vi.fn() }));

import type { Shape } from '../shapes/Shape';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { useCollaborationStore } from './collaborationStore';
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
  canvas().clear();
  usePendingSyncPages.setState({ pending: {} });
  useDocumentRegistry.setState({ entries: {} });
  useConnectionStore.setState({ status: 'connecting' });
  useCollaborationStore.setState({ isActive: false, isSynced: false, syncEpoch: 0, isIdbSynced: false, config: null });
  relayHas(box('theirs'));
});
afterEach(() => {
  act(() => collab().stopSession());
  vi.useRealTimers();
});

describe('a workspace document opened while the relay is out of reach, with a sign-in', () => {
  it.each([
    ['the browser is offline', () => online.mockReturnValue(false), () => {}],
    ['the browser goes offline', () => {}, () => act(() => void window.dispatchEvent(new Event('offline')))],
    ['connecting fails', () => {}, () => status('error')],
    ['nothing comes of connecting', () => {}, () => act(() => void vi.advanceTimersByTime(RELAY_WAIT_MS))],
  ])('keeps what is drawn when %s', (_, before, after) => {
    before();
    open({ token: 't', room: relay, body: [box('theirs')] });
    after();
    act(() => canvas().addShape(box('mine')));
    expect(mine().getMap('shapes:p1').has('mine')).toBe(true); // kept on this device too

    someoneDraws(box('meanwhile'));
    relayAnswers();
    expect(drawn()).toEqual(['meanwhile', 'mine', 'theirs']);
    expect(relayShapes()).toEqual(['meanwhile', 'mine', 'theirs']);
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

  it('is judged afresh for the next document', () => {
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs')] });
    expect(collab().isAdopted).toBe(true);
    act(() => collab().stopSession());
    online.mockReturnValue(true);
    open({ token: 't', room: relay, body: [box('theirs'), box('newer, in the saved body')] });
    expect(drawn()).toContain('newer, in the saved body');
  });

  it('keeps waiting for a relay that has answered', () => {
    open({ token: 't', room: relay, body: [box('theirs'), box('newer, in the saved body')] });
    status('authenticated');
    act(() => void vi.advanceTimersByTime(RELAY_WAIT_MS * 2));
    expect(drawn()).toContain('newer, in the saved body'); // not replaced by this device's older data
    expect(collab().isAdopted).toBe(false);
  });

  it("leaves a document alone that the relay doesn't have: it's saved another way", () => {
    useDocumentRegistry.setState({
      entries: { plan: { record: { id: 'plan', type: 'remote', syncState: 'error' }, isLoading: false } } as never,
    });
    online.mockReturnValue(false);
    open({ token: 't', room: relay, body: [box('theirs'), box('saved')] });
    expect(drawn()).toEqual(['saved', 'theirs']);
    expect(collab().isAdopted).toBe(false);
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

  it('stays as it was saved when the saved document has shapes this device has no sync data for', () => {
    open({ token: 't', room: relay, body: [box('saved')] });
    act(() => canvas().updateShape('saved', { x: 5 }));
    status('error');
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

  it('keeps what was drawn before the connection failed', () => {
    open({ token: 't', room: relay, body: [], arrange: () => secondPage() });
    act(() => canvas().addShape(box('first')));
    showPage('p2');
    act(() => canvas().addShape(box('second')));
    status('error');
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
