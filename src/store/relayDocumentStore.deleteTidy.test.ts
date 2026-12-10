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
import { useTrashStore } from './trashStore';
import { useNotificationStore } from './notificationStore';

const provider = (deleteDocument: () => Promise<void>) => ({ deleteDocument }) as unknown as DocumentProvider;

beforeEach(() => {
  localStorage.clear();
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

  it('removes its stored copy and what was kept for it: nothing lists it any more (DSK-315)', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify({ id: 'doc-a', isRelayDocument: true, modifiedAt: 1 }));
    localStorage.setItem('docushark-kept-files', JSON.stringify({ 'doc-a': ['f'.repeat(64)], other: ['e'.repeat(64)] }));
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ 'doc-a': 1, other: 2 }));

    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    expect(JSON.parse(localStorage.getItem('docushark-kept-files')!)).toEqual({ other: ['e'.repeat(64)] });
    expect(JSON.parse(localStorage.getItem('docushark-refused-saves')!)).toEqual({ other: 2 });
  });

  it('keeps a personal document with the same id: Move to Personal deletes the workspace’s', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    const personal = JSON.stringify({ id: 'doc-a', isRelayDocument: false, modifiedAt: 1 });
    localStorage.setItem('docushark-doc-doc-a', personal);

    await useRelayDocumentStore.getState().deleteFromHost('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBe(personal);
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

describe('trashRelayDocument (DSK-315)', () => {
  const docA = (extra: Record<string, unknown>) => ({ id: 'doc-a', pages: {}, pageOrder: [], isRelayDocument: true, ...extra });

  it('keeps the newer of memory and the stored copy in Trash: the delete removes the stored one', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'In memory', modifiedAt: 1 }) as never } });
    localStorage.setItem('docushark-doc-doc-a', JSON.stringify(docA({ name: 'Stored, newer', modifiedAt: 2 })));

    await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
    expect(localStorage.getItem('docushark-doc-doc-a')).toBeNull();
    expect(JSON.parse(localStorage.getItem('docushark-trash-doc-doc-a')!).name).toBe('Stored, newer');
  });

  it('says the copy isn’t in Trash when there was no room for it', async () => {
    useRelayDocumentStore.getState().setProvider(provider(async () => undefined));
    useRelayDocumentStore.setState({ documentCache: { 'doc-a': docA({ name: 'Plan', modifiedAt: 1 }) as never } });
    const trashStranded = useTrashStore.getState().trashStranded;
    useTrashStore.setState({ trashStranded: () => false });
    const warning = vi.spyOn(useNotificationStore.getState(), 'warning');
    try {
      await useRelayDocumentStore.getState().trashRelayDocument('doc-a');
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('no room'));
    } finally {
      useTrashStore.setState({ trashStranded });
      warning.mockRestore();
    }
  });
});
