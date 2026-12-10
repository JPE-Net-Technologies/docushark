/** Quick open lists what Documents does: local documents, and this workspace's (DSK-320). */
import { beforeEach, expect, it } from 'vitest';
import { clearRememberedWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { DOCUMENT_RESULTS_ID } from './documentResults';
import { getResultSources } from './resultSources';

const signInTo = (id: string) =>
  useConnectionStore.getState().setToken(`x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`, null);
const meta = (id: string) => ({ id, name: `Plan ${id}`, pageCount: 1, createdAt: 0, modifiedAt: 0 });
const found = () => getResultSources().find((source) => source.id === DOCUMENT_RESULTS_ID)!.search('plan').map((item) => item.id).sort();

beforeEach(() => {
  useDocumentRegistry.getState().reset();
  useConnectionStore.getState().reset();
  clearRememberedWorkspaceId();
});

it('lists local documents and those of the workspace signed in to, but not the open one', () => {
  const registry = useDocumentRegistry.getState();
  signInTo('ws-a');
  registry.registerRemote(meta('theirs'), 'relay', 'owner', 'synced');
  signInTo('ws-b');
  registry.registerRemote(meta('ours'), 'relay', 'owner', 'synced');
  registry.registerLocal(meta('mine'));
  registry.registerLocal(meta('open'));
  registry.setActiveDocument('open');
  expect(found()).toEqual(['mine', 'ours']);
});
