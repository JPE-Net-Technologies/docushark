/**
 * Outbound document updates are merged into one SYNC frame per short window
 * (DSK-35). The relay's per-workspace write bucket counts frames, and one frame
 * per update threw a long drag (an update per pointer move) over it within
 * seconds. Nothing a collaborator can see waits longer than the window, and a
 * deliberate disconnect, a switch of document and a hidden page all send what
 * is waiting at once.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { vi } from 'vitest';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { UnifiedSyncProvider, SYNC_COALESCE_MS } from './UnifiedSyncProvider';
import { MESSAGE_SYNC, MESSAGE_JOIN_DOC, decodeMessageType } from './protocol';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {}
  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  /** The server or the network closes it. */
  drop(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: '' });
  }
  send(data: Uint8Array): void {
    if (this.readyState !== MockWebSocket.OPEN) throw new Error('send on a socket that is not open');
    this.sent.push(new Uint8Array(data));
  }
  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }
}

let socket: MockWebSocket;
const realWebSocket = globalThis.WebSocket;

/** The `messageYjsUpdate` frames sent, in order. */
function updateFrames(): Uint8Array[] {
  return socket.sent.filter((m) => m[0] === MESSAGE_SYNC && m[1] === syncProtocol.messageYjsUpdate);
}

/** Apply every update frame sent to a fresh document. */
function replica(): Y.Doc {
  const out = new Y.Doc();
  for (const frame of updateFrames()) {
    const decoder = decoding.createDecoder(frame);
    decoding.readVarUint(decoder); // MESSAGE_SYNC
    syncProtocol.readSyncMessage(decoder, { length: 0 } as never, out, null);
  }
  return out;
}

describe('UnifiedSyncProvider merges outbound updates (DSK-35)', () => {
  it('sends what’s waiting before it syncs again, which tells whether the relay has it all', () => {
    doc.getMap('shapes').set('a', 1);
    const before = socket.sent.length;
    provider.requestSync();
    const kinds = socket.sent.slice(before).map((m) => (m[0] === MESSAGE_SYNC ? m[1] : 'join'));
    expect(kinds).toEqual([syncProtocol.messageYjsUpdate, 'join', syncProtocol.messageYjsSyncStep1]);
    expect(provider.isSynced()).toBe(false);
  });

  let doc: Y.Doc;
  let provider: UnifiedSyncProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = class extends MockWebSocket {
      constructor(url: string) {
        super(url);
        socket = this;
      }
    };
    doc = new Y.Doc();
    provider = new UnifiedSyncProvider(doc, {
      url: 'ws://localhost:9876',
      documentId: 'doc-a',
      autoReconnect: false,
      reconnectJitter: false,
    });
    provider.connect();
    socket.open();
    socket.sent = [];
  });

  afterEach(() => {
    provider.destroy();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket;
    vi.useRealTimers();
  });

  it('sends a burst of updates as one frame, carrying every change', () => {
    const shape = doc.getMap('shape');
    for (let x = 1; x <= 30; x++) shape.set('x', x);
    expect(updateFrames()).toHaveLength(0);

    vi.advanceTimersByTime(SYNC_COALESCE_MS);

    expect(updateFrames()).toHaveLength(1);
    expect(replica().getMap('shape').get('x')).toBe(30);
  });

  it('sends updates further apart than the window separately', () => {
    doc.getMap('shape').set('x', 1);
    vi.advanceTimersByTime(SYNC_COALESCE_MS);
    doc.getMap('shape').set('x', 2);
    vi.advanceTimersByTime(SYNC_COALESCE_MS);

    expect(updateFrames()).toHaveLength(2);
    expect(replica().getMap('shape').get('x')).toBe(2);
  });

  it('sends what is waiting before a deliberate disconnect', () => {
    doc.getMap('shape').set('x', 7);
    provider.disconnect();

    expect(updateFrames()).toHaveLength(1);
    expect(replica().getMap('shape').get('x')).toBe(7);
  });

  it('sends what is waiting before joining another document', () => {
    doc.getMap('shape').set('x', 3);
    provider.joinDocument('doc-b');

    const kinds = socket.sent.map((m) => (m[0] === MESSAGE_SYNC ? 'sync' : decodeMessageType(m)));
    expect(kinds.indexOf('sync')).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf('sync')).toBeLessThan(kinds.indexOf(MESSAGE_JOIN_DOC));
  });

  it('sends what is waiting when the page is hidden', () => {
    doc.getMap('shape').set('x', 9);
    window.dispatchEvent(new Event('pagehide'));

    expect(updateFrames()).toHaveLength(1);
  });

  it('lets go of what is waiting when the socket drops, even if a new one opens at once', () => {
    doc.getMap('shape').set('x', 4);
    socket.drop();
    // A new socket opens inside the window: stale frames must not go out on
    // it, not even with the join it sends on opening. Its sync exchange
    // carries the change instead.
    provider.connect();
    socket.open();

    expect(() => vi.advanceTimersByTime(SYNC_COALESCE_MS)).not.toThrow();
    expect(updateFrames()).toHaveLength(0);
  });

  it('sends what is waiting before leaving the document', () => {
    doc.getMap('shape').set('x', 6);
    provider.leaveDocument();

    expect(updateFrames()).toHaveLength(1);
  });

  it('sends what is waiting when the page turns hidden', () => {
    doc.getMap('shape').set('x', 8);
    const visibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      if (visibility) expect(document.visibilityState).toBe('visible');
    }

    expect(updateFrames()).toHaveLength(1);
  });

  it('never sends back the updates the relay sent', () => {
    const remote = new Y.Doc();
    remote.getMap('shape').set('x', 5);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote), provider);
    vi.advanceTimersByTime(SYNC_COALESCE_MS);

    expect(updateFrames()).toHaveLength(0);
  });
});
