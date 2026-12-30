/**
 * This device's IndexedDB, in memory, as jsdom has none: the documents' sync data
 * by room, as y-indexeddb keeps it, the offline copies and the queued saves. It
 * outlives `vi.resetModules()`, as the real one does a restart of the app.
 *
 * Mock the package with it, `vi.mock('y-indexeddb', () => import('../test/deviceDatabases'))`,
 * and call {@link plugInDatabases} before the app starts.
 */
import { vi } from 'vitest';
import { applyUpdate, encodeStateAsUpdate, type Doc } from 'yjs';

type Row = Record<string, unknown>;
interface Store {
  keyPath: string;
  rows: Map<unknown, Row>;
}
interface Device {
  /** The updates in each room. */
  rooms: Map<string, Uint8Array[]>;
  databases: Map<string, Map<string, Store>>;
}
const holder = globalThis as unknown as { __device?: Device };
export const device: Device = (holder.__device ??= { rooms: new Map(), databases: new Map() });

/** The room of a document, if it has one. */
export const roomOf = (docId: string) => [...device.rooms.keys()].find((room) => room.endsWith(`:${docId}`));

/** y-indexeddb: its database takes a moment to open, and what a Y.Doc has by then is written whole. */
export class IndexeddbPersistence {
  readonly whenSynced: Promise<this>;
  private isOpen = false;
  constructor(private readonly room: string, private readonly doc: Doc) {
    doc.on('update', this.keep);
    this.whenSynced = new Promise((resolve) => setTimeout(resolve, 5)).then(() => {
      const kept = device.rooms.get(room) ?? [];
      const before = [...kept];
      device.rooms.set(room, kept);
      kept.push(encodeStateAsUpdate(doc));
      this.isOpen = true;
      before.forEach((update) => applyUpdate(doc, update, this));
      return this;
    });
  }
  private keep = (update: Uint8Array, origin: unknown) => {
    if (this.isOpen && origin !== this) device.rooms.get(this.room)?.push(update);
  };
  async destroy(): Promise<void> {
    this.doc.off('update', this.keep);
    await this.whenSynced;
  }
}

/** The databases that hold documents. The others say that they can't be opened. */
const HELD = ['docushark-relay-cache', 'docushark-sync-queue'];

/** What answers a request, or an opened database, a moment later. */
function answering(result: () => unknown, before?: (event: object) => void) {
  const request: { result?: unknown; onsuccess?: (event: object) => void; onupgradeneeded?: (event: object) => void } = {};
  queueMicrotask(() => {
    request.result = result();
    before?.({ target: request });
    request.onsuccess?.({ target: request });
  });
  return request;
}

const objectStore = ({ keyPath, rows }: Store) => ({
  put: (row: Row) => answering(() => void rows.set(row[keyPath], structuredClone(row))),
  get: (key: unknown) => answering(() => structuredClone(rows.get(key))),
  getAll: () => answering(() => structuredClone([...rows.values()])),
  delete: (key: unknown) => answering(() => void rows.delete(key)),
  clear: () => answering(() => rows.clear()),
});

function open(name: string) {
  if (!HELD.includes(name)) throw new Error('not here');
  const isNew = !device.databases.has(name);
  const stores = device.databases.get(name) ?? new Map<string, Store>();
  device.databases.set(name, stores);
  const database = {
    objectStoreNames: { contains: (store: string) => stores.has(store) },
    createObjectStore: (store: string, { keyPath }: { keyPath: string }) => {
      stores.set(store, { keyPath, rows: new Map() });
      return { createIndex: () => undefined };
    },
    transaction: (store: string) => {
      const transaction: { objectStore: () => unknown; oncomplete?: () => void } = { objectStore: () => objectStore(stores.get(store)!) };
      setTimeout(() => transaction.oncomplete?.());
      return transaction;
    },
    close: () => undefined,
  };
  const request = answering(() => database, (event) => isNew && request.onupgradeneeded?.(event));
  return request;
}

/** It goes once whoever is opening it has, and has closed it. */
function deleteDatabase(room: string) {
  const request: { onsuccess?: () => void } = {};
  setTimeout(() => {
    device.rooms.delete(room);
    request.onsuccess?.();
  }, 10);
  return request;
}

/** Give the app these databases, empty unless `kept`. */
export function plugInDatabases(kept = false): void {
  if (!kept) {
    device.rooms.clear();
    // The app keeps those that it has opened.
    device.databases.forEach((stores) => stores.forEach(({ rows }) => rows.clear()));
  }
  vi.stubGlobal('indexedDB', { open, deleteDatabase });
}
