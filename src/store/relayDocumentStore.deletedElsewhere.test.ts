/**
 * DSK-269 — a document deleted while this window wasn't listening leaves the
 * library at the next listing, but only on the relay's definite word.
 *
 * A listing adds and updates entries; only a Deleted event removed one. Now each
 * of this relay's and workspace's entries that a listing leaves out is asked
 * about, and only "deleted" (410) moves the copy to Trash: a cold relay index can
 * leave a live document out for a moment (JP-395, JP-397), so a 404 or 403 keeps it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strandDocumentsDeletedElsewhere, useRelayDocumentStore } from './relayDocumentStore';
import { useDocumentRegistry } from './documentRegistry';
import { activeWorkspaceId } from './activeWorkspace';
import { toCachedDocument, toRemoteDocument, type DocumentRecord } from '../types/DocumentRegistry';
import type { DocumentMetadata } from '../types/Document';

const RELAY = 'relay-1';

function meta(id: string): DocumentMetadata {
  return { id, name: id, createdAt: 1, modifiedAt: 2, pageCount: 1 } as DocumentMetadata;
}

function remote(id: string, relayId = RELAY, workspaceId = activeWorkspaceId()): DocumentRecord {
  return toRemoteDocument(meta(id), relayId, workspaceId, 'editor', 'synced');
}

function seed(records: DocumentRecord[]): void {
  useDocumentRegistry.setState({
    entries: Object.fromEntries(records.map((record) => [record.id, { record, isLoading: false }])),
  });
}

/** The relay's answer for each id: a body, or an error carrying a status. */
function provider(answers: Record<string, number>) {
  return {
    getDocument: vi.fn(async (id: string) => {
      const status = answers[id] ?? 200;
      if (status === 200) return { document: { id } as never };
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    }),
  };
}

const strand = vi.fn();
const original = useRelayDocumentStore.getState().strandOrDemoteDeletedDoc;

beforeEach(() => {
  strand.mockReset();
  useRelayDocumentStore.setState({ strandOrDemoteDeletedDoc: strand });
});

afterEach(() => {
  useRelayDocumentStore.setState({ strandOrDemoteDeletedDoc: original });
  useDocumentRegistry.setState({ entries: {} });
});

describe('strandDocumentsDeletedElsewhere (DSK-269)', () => {
  it('moves to Trash only what the relay says was deleted', async () => {
    seed([
      remote('listed'),
      remote('gone'),
      toCachedDocument(remote('cached-gone') as never),
      remote('cold-index'),
      remote('no-access'),
    ]);
    const relay = provider({ gone: 410, 'cached-gone': 410, 'cold-index': 404, 'no-access': 403 });

    const stranded = await strandDocumentsDeletedElsewhere(relay, new Set(['listed']), RELAY);

    expect(stranded.sort()).toEqual(['cached-gone', 'gone']);
    expect(strand.mock.calls.map(([id]) => id).sort()).toEqual(['cached-gone', 'gone']);
    // A listed document is never asked about.
    expect(relay.getDocument.mock.calls.map(([id]) => id)).not.toContain('listed');
  });

  it("leaves other relays' and other workspaces' documents alone", async () => {
    seed([remote('elsewhere', 'relay-2'), remote('other-workspace', RELAY, 'ws-other')]);
    const relay = provider({ elsewhere: 410, 'other-workspace': 410 });

    expect(await strandDocumentsDeletedElsewhere(relay, new Set(), RELAY)).toEqual([]);
    expect(relay.getDocument).not.toHaveBeenCalled();
    expect(strand).not.toHaveBeenCalled();
  });

  it('leaves an entry already gone by the time the relay answers', async () => {
    seed([remote('gone')]);
    const relay = {
      getDocument: vi.fn(async () => {
        // The live Deleted event wins the race and removes the entry first.
        useDocumentRegistry.setState({ entries: {} });
        throw Object.assign(new Error('HTTP 410'), { status: 410 });
      }),
    };

    expect(await strandDocumentsDeletedElsewhere(relay, new Set(), RELAY)).toEqual([]);
    expect(strand).not.toHaveBeenCalled();
  });

  it('keeps a document when the relay cannot be asked', async () => {
    seed([remote('offline')]);
    const relay = { getDocument: vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))) };

    expect(await strandDocumentsDeletedElsewhere(relay, new Set(), RELAY)).toEqual([]);
    expect(strand).not.toHaveBeenCalled();
  });

  it('runs after each listing, so a refresh drops what was deleted meanwhile', async () => {
    seed([remote('gone')]);
    const relay = {
      ...provider({ gone: 410 }),
      listDocuments: vi.fn(async () => []),
      saveDocument: vi.fn(),
      deleteDocument: vi.fn(),
    };
    const connection = await import('./connectionStore');
    const host = connection.useConnectionStore.getState().host;
    connection.useConnectionStore.setState({ host: { ...(host ?? {}), address: RELAY } as never });
    useRelayDocumentStore.getState().setProvider(relay as never);
    try {
      await useRelayDocumentStore.getState().fetchDocumentList();
      await vi.waitFor(() => expect(strand).toHaveBeenCalledWith('gone'));
    } finally {
      useRelayDocumentStore.getState().setProvider(null);
      connection.useConnectionStore.setState({ host });
    }
  });
});
