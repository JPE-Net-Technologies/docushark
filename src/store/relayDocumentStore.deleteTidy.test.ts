/**
 * Once the relay has deleted a document, the tidying on this device is
 * best-effort: a failure there (an IndexedDB request refused) isn't a failed
 * delete. It was reported as one, "wasn't deleted", for a document gone for
 * everyone, and the Trash copy the confirm promised was never stashed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cacheMock = vi.hoisted(() => ({
  get: vi.fn(async () => null as unknown),
  put: vi.fn(async () => {}),
  getCachedIdsForHost: vi.fn(() => [] as string[]),
  getMeta: vi.fn(() => null),
  remove: vi.fn(async () => {}),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cacheMock }));
vi.mock('../api/webClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/webClient')>();
  return { ...original, webClient: { ...original.webClient, revokeShareLink: async () => undefined } };
});

import { useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';

const provider = (deleteDocument: () => Promise<void>) => ({ deleteDocument }) as unknown as DocumentProvider;

beforeEach(() => {
  cacheMock.remove.mockReset().mockResolvedValue(undefined);
  useRelayDocumentStore.getState().setProvider(null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('deleteFromHost', () => {
  it('resolves once the relay has deleted it, even if tidying this device fails', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    cacheMock.remove.mockRejectedValueOnce(new Error('IndexedDB request refused'));

    await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a')).resolves.toBeUndefined();
    expect(cacheMock.remove).toHaveBeenCalled();
  });

  it('still throws when the relay refuses, and tidies nothing', async () => {
    useRelayDocumentStore.getState().setProvider(
      provider(async () => {
        throw new Error('refused');
      }),
    );

    await expect(useRelayDocumentStore.getState().deleteFromHost('doc-a')).rejects.toThrow('refused');
    expect(cacheMock.remove).not.toHaveBeenCalled();
  });
});
