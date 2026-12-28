/**
 * Making somebody else a document's owner, as the server does it (`transfer_ownership_as` in
 * relay/src/server/documents.rs): what the question before it says, and what the editor shows
 * after it, both go by this.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handedOver } from './handedOver';
import { getEffectivePermission, useRelayDocumentStore, type DocumentProvider } from './relayDocumentStore';
import { useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';
import type { DocumentMetadata, DocumentShare } from '../types/Document';

const share = (userId: string, permission: 'view' | 'edit'): DocumentShare => ({ userId, userName: userId, permission, sharedAt: 1 });
const plan = (ownerId: string | undefined, sharedWith: DocumentShare[] = []): DocumentMetadata => ({
  id: 'plan',
  name: 'Plan',
  pageCount: 1,
  createdAt: 1,
  modifiedAt: 1,
  sharedWith,
  ...(ownerId ? { ownerId, ownerName: ownerId } : {}),
});
const BEN = { id: 'ben', name: 'Ben' };
const onIt = (doc: DocumentMetadata) => doc.sharedWith?.map((s) => `${s.userId} ${s.permission}`);

describe('a document handed over', () => {
  it('has the new owner, who is no longer somebody it’s shared with', () => {
    const after = handedOver(plan('ada', [share('ben', 'edit'), share('dev', 'view')]), BEN, 'ada');
    expect(after).toMatchObject({ ownerId: 'ben', ownerName: 'Ben' });
    expect(onIt(after)).toEqual(['dev view', 'ada edit']);
  });

  it('keeps whoever asked on it, and not the owner before', () => {
    const after = handedOver(plan('chloe', [share('ben', 'edit')]), BEN, 'ada');
    expect(onIt(after)).toEqual(['ada edit']);
    expect(getEffectivePermission(after, 'chloe', 'member')).toBe('none');
  });

  it('changes no share somebody has already', () => {
    const after = handedOver(plan('chloe', [share('chloe', 'view'), share('ada', 'view')]), BEN, 'ada');
    expect(onIt(after)).toEqual(['chloe view', 'ada view']);
  });

  it('leaves the document it was given alone', () => {
    const before = plan('ada', [share('ben', 'edit')]);
    handedOver(before, BEN, 'ada');
    expect(before).toEqual(plan('ada', [share('ben', 'edit')]));
  });
});

describe('what the editor holds afterwards', () => {
  const signInAs = (id: string, role: string) => useConnectionStore.getState().setUser({ id, username: id, role });
  const transfer = vi.fn(async () => undefined);
  const held = () => {
    const record = useDocumentRegistry.getState().entries['plan']?.record;
    return record?.type === 'remote' ? { owner: record.ownerId, name: record.ownerName, mine: record.permission } : null;
  };
  const seed = (doc: DocumentMetadata, mine: 'owner' | 'editor') => {
    useRelayDocumentStore.setState({ relayDocuments: { plan: doc } });
    useDocumentRegistry.getState().registerRemote(doc, 'relay', mine);
  };

  beforeEach(() => {
    transfer.mockReset().mockResolvedValue(undefined);
    useRelayDocumentStore.getState().setProvider({ transferDocumentOwnership: transfer } as unknown as DocumentProvider);
  });
  afterEach(() => {
    useRelayDocumentStore.getState().setProvider(null);
    useRelayDocumentStore.setState({ relayDocuments: {}, error: null });
    useDocumentRegistry.setState({ entries: {} });
    useConnectionStore.getState().reset();
  });

  it('somebody who gives their own document away can still edit it, and no more', async () => {
    signInAs('ada', 'member');
    seed(plan('ada', [share('ben', 'edit')]), 'owner');
    await useRelayDocumentStore.getState().transferDocumentOwnership('plan', 'ben', 'Ben');
    expect(transfer).toHaveBeenCalledWith('plan', 'ben', 'Ben');
    expect(held()).toEqual({ owner: 'ben', name: 'Ben', mine: 'editor' });
    expect(onIt(useRelayDocumentStore.getState().relayDocuments['plan']!)).toEqual(['ada edit']);
  });

  it('the workspace’s owner still manages it, whoever’s it was', async () => {
    signInAs('ada', 'owner');
    seed(plan('chloe', [share('ben', 'edit')]), 'owner');
    await useRelayDocumentStore.getState().transferDocumentOwnership('plan', 'ben', 'Ben');
    expect(held()).toEqual({ owner: 'ben', name: 'Ben', mine: 'owner' });
  });

  it('nothing changes when the server refuses', async () => {
    signInAs('ada', 'member');
    seed(plan('ada', [share('ben', 'edit')]), 'owner');
    transfer.mockRejectedValue(new Error('no'));
    await expect(useRelayDocumentStore.getState().transferDocumentOwnership('plan', 'ben', 'Ben')).rejects.toThrow('no');
    expect(held()).toEqual({ owner: 'ada', name: 'ada', mine: 'owner' });
    expect(onIt(useRelayDocumentStore.getState().relayDocuments['plan']!)).toEqual(['ben edit']);
  });
});
