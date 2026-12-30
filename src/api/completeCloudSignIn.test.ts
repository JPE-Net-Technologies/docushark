import { describe, it, expect, vi, beforeEach } from 'vitest';

// Seams: assert sign-in stands up the REST-only provider and never starts a WS
// collab session for a placeholder doc (the JOIN_DOC=default bug).
const h = vi.hoisted(() => ({
  saveConnection: vi.fn(async () => {}),
  setToken: vi.fn(),
  standUpRestProvider: vi.fn(),
  getRecord: vi.fn((_id: string) => undefined as unknown),
  ensureCollabSessionForDoc: vi.fn(async () => {}),
  // A live collab engine is itself proof of a relay doc (local docs never get one),
  // so an already-active session for the doc is a valid sign-in reopen signal even
  // when the registry record hasn't loaded yet (JP-392 boot-cached path).
  collabState: { isActive: false, config: null as { documentId: string } | null },
  open: 'plan' as string | null,
  newDocument: vi.fn(),
  info: vi.fn(),
}));

vi.mock('./relayConnection', () => ({ saveConnection: h.saveConnection }));
vi.mock('./restoreCloudSession', () => ({ standUpRestProvider: h.standUpRestProvider }));
vi.mock('../store/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ setToken: h.setToken }) },
}));
vi.mock('../store/documentRegistry', () => ({
  useDocumentRegistry: { getState: () => ({ getRecord: h.getRecord }) },
}));
vi.mock('../collaboration/collaborationStore', () => ({
  useCollaborationStore: { getState: () => h.collabState },
}));
vi.mock('../collaboration/ensureCollabSession', () => ({
  ensureCollabSessionForDoc: h.ensureCollabSessionForDoc,
}));

vi.mock('../store/persistenceStore', () => ({
  usePersistenceStore: { getState: () => ({ currentDocumentId: h.open, currentDocumentName: 'Plan', newDocument: h.newDocument }) },
}));
vi.mock('../store/notificationStore', () => ({ useNotificationStore: { getState: () => ({ info: h.info }) } }));

import { registerOpenDocumentIdSource } from '../collaboration/openDocumentSource';
import { useStyleProfileStore } from '../store/styleProfileStore';
import { completeCloudSignIn } from './completeCloudSignIn';
import { attemptTokenRefreshOutcome, registerTokenRefresher, sessionEpochNow, __resetForTests } from './tokenRefresh';

const base = {
  relayUrl: 'http://localhost:9876',
  cloudBaseUrl: 'https://cloud.test',
  token: 'JWT',
  expiresAt: 123,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.getRecord.mockReturnValue(undefined);
  h.collabState.isActive = false;
  h.collabState.config = null;
});

describe('signing in with a workspace document open (DSK-320)', () => {
  const token = `x.${btoa(JSON.stringify({ wsp: [{ id: 'ws-b', role: 'member' }] }))}.x`;

  it('closes one of another workspace, before the new token is in use', async () => {
    h.getRecord.mockReturnValue({ type: 'cached', workspaceId: 'ws-a' });
    h.collabState.isActive = true;
    h.collabState.config = { documentId: 'plan' };
    await completeCloudSignIn({ ...base, token, documentId: 'plan' });
    expect(h.newDocument).toHaveBeenCalledTimes(1);
    expect(h.newDocument.mock.invocationCallOrder[0]).toBeLessThan(h.setToken.mock.invocationCallOrder[0]!);
    expect(h.info).toHaveBeenCalledWith(expect.stringContaining('“Plan”'));
    expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });

  it('leaves alone what was opened while the sign-in was under way', async () => {
    h.getRecord.mockReturnValue({ type: 'cached', workspaceId: 'ws-a' });
    h.open = 'my-notes';
    await completeCloudSignIn({ ...base, token, documentId: 'plan' });
    h.open = 'plan';
    expect(h.newDocument).not.toHaveBeenCalled();
    expect(h.info).not.toHaveBeenCalled();
    expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });

  describe('with another document opened while it was under way', () => {
    beforeEach(() => {
      h.open = 'notes';
      registerOpenDocumentIdSource(() => h.open);
      return () => {
        h.open = 'plan';
        registerOpenDocumentIdSource(null);
      };
    });

    it.each([['one', 'plan'], ['none', null]])('joins that one, when it began with %s open', async (_, documentId) => {
      h.getRecord.mockReturnValue({ type: 'cached', workspaceId: 'ws-b' });
      await completeCloudSignIn({ ...base, token, documentId });
      expect(h.ensureCollabSessionForDoc.mock.calls).toEqual([['notes']]);
      expect(h.newDocument).not.toHaveBeenCalled();
    });

    it('closes that one when it’s of another workspace', async () => {
      h.getRecord.mockReturnValue({ type: 'cached', workspaceId: 'ws-a' });
      await completeCloudSignIn({ ...base, token, documentId: null });
      expect(h.newDocument).toHaveBeenCalledTimes(1);
      expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
    });

    it('joins and closes nothing when it isn’t told of an open one', async () => {
      for (const workspaceId of ['ws-a', 'ws-b']) {
        h.getRecord.mockReturnValue({ type: 'cached', workspaceId });
        await completeCloudSignIn({ ...base, token });
      }
      expect(h.newDocument).not.toHaveBeenCalled();
      expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
    });
  });

  it('goes on with one of the same workspace', async () => {
    h.getRecord.mockReturnValue({ type: 'cached', workspaceId: 'ws-b' });
    await completeCloudSignIn({ ...base, token, documentId: 'plan' });
    expect(h.newDocument).not.toHaveBeenCalled();
    expect(h.ensureCollabSessionForDoc).toHaveBeenCalledWith('plan');
  });
});

describe('the saved styles on this device', () => {
  const style = (scope: 'local' | 'workspace') => ({ id: scope, name: scope, properties: { fill: null, stroke: null, strokeWidth: 1, opacity: 1 }, createdAt: 1, favorite: false, scope });
  const kept = () => useStyleProfileStore.getState().profiles.filter((p) => !p.id.startsWith('default-')).map((p) => p.name);
  const token = `x.${btoa(JSON.stringify({ wsp: [{ id: 'ws-b', role: 'member' }] }))}.x`;
  beforeEach(() => {
    useStyleProfileStore.setState({ profiles: [style('local'), style('workspace')] });
    return () => localStorage.clear();
  });

  it('lose the last workspace’s before another’s token is in use, and keep your own', async () => {
    localStorage.setItem('docushark-last-workspace-id', 'ws-a');
    const atToken: string[][] = [];
    h.setToken.mockImplementationOnce(() => void atToken.push(kept()));
    await completeCloudSignIn({ ...base, token });
    expect(atToken).toEqual([['local']]);
  });

  it('stay when it’s the same workspace again, as after a lapsed session', async () => {
    localStorage.setItem('docushark-last-workspace-id', 'ws-b');
    await completeCloudSignIn({ ...base, token });
    expect(kept()).toEqual(['local', 'workspace']);
  });

  it('stay when the sign-in fails', async () => {
    localStorage.setItem('docushark-last-workspace-id', 'ws-a');
    h.saveConnection.mockImplementationOnce(async () => {
      throw new Error('quota');
    });
    await expect(completeCloudSignIn({ ...base, token })).rejects.toThrow('quota');
    expect(kept()).toEqual(['local', 'workspace']);
  });
});

describe('completeCloudSignIn (REST-only sign-in, JP — phantom-join fix)', () => {
  it('marks the session change, saves, then sets the token (DSK-320)', async () => {
    // Saved first: the title bar and the workspace rail read the saved name
    // when the token changes. Marked before the save: a renewal of the
    // previous session answering during it must not save its old workspace.
    const before = sessionEpochNow();
    const seen: Array<{ step: string; epoch: number }> = [];
    h.saveConnection.mockImplementationOnce(async () => void seen.push({ step: 'save', epoch: sessionEpochNow() }));
    h.setToken.mockImplementationOnce(() => void seen.push({ step: 'setToken', epoch: sessionEpochNow() }));
    await completeCloudSignIn(base);
    expect(seen.map((s) => s.step).slice(0, 2)).toEqual(['save', 'setToken']);
    expect(seen[0]!.epoch).toBeGreaterThan(before);
  });

  it('starts no renewal until its token is set, and ends the change even if the save fails (DSK-320)', async () => {
    __resetForTests();
    const refresher = vi.fn(async () => ({ token: 'R', expiresAt: null }));
    registerTokenRefresher(refresher);
    const during: string[] = [];
    h.saveConnection.mockImplementationOnce(async () => void during.push(await attemptTokenRefreshOutcome()));
    await completeCloudSignIn(base);
    expect(during).toEqual(['superseded']);
    expect(refresher).not.toHaveBeenCalled();

    h.saveConnection.mockImplementationOnce(async () => {
      throw new Error('quota');
    });
    await expect(completeCloudSignIn(base)).rejects.toThrow('quota');
    expect(await attemptTokenRefreshOutcome()).not.toBe('superseded');
    expect(refresher).toHaveBeenCalledTimes(1);
    __resetForTests();
  });

  it('persists, sets token, and stands up the REST provider — no doc id', async () => {
    await completeCloudSignIn(base);
    expect(h.saveConnection).toHaveBeenCalledWith('http://localhost:9876', 'JWT', {
      cloudBaseUrl: 'https://cloud.test',
      jwtExpiresAt: 123,
    });
    expect(h.setToken).toHaveBeenCalledWith('JWT', 123);
    expect(h.standUpRestProvider).toHaveBeenCalledWith('http://localhost:9876', 'JWT');
    expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });

  it('does NOT open a session for a local doc (no phantom JOIN)', async () => {
    h.getRecord.mockReturnValue({ type: 'local' });
    await completeCloudSignIn({ ...base, documentId: 'default' });
    expect(h.standUpRestProvider).toHaveBeenCalled();
    expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });

  it('does NOT open a session for an unknown doc id (e.g. the scratch default)', async () => {
    h.getRecord.mockReturnValue(undefined);
    await completeCloudSignIn({ ...base, documentId: 'default' });
    expect(h.ensureCollabSessionForDoc).not.toHaveBeenCalled();
  });

  it('JP-392: opens the live session for the active doc when its registry record is missing', async () => {
    // Boot-cached doc: warmupCache loaded its content but no record, and the REST
    // list re-fetch is still async — so getRecord is undefined at sign-in. The live
    // engine for this exact doc is the reliable signal that it's a relay doc.
    h.getRecord.mockReturnValue(undefined);
    h.collabState.isActive = true;
    h.collabState.config = { documentId: 'doc-9' };

    await completeCloudSignIn({ ...base, documentId: 'doc-9' });

    expect(h.ensureCollabSessionForDoc).toHaveBeenCalledWith('doc-9');
  });

  it('opens the live session only for a known relay doc', async () => {
    h.getRecord.mockReturnValue({ type: 'remote' });
    await completeCloudSignIn({ ...base, documentId: 'doc-42' });
    expect(h.ensureCollabSessionForDoc).toHaveBeenCalledWith('doc-42');

    h.getRecord.mockReturnValue({ type: 'cached' });
    await completeCloudSignIn({ ...base, documentId: 'doc-7' });
    expect(h.ensureCollabSessionForDoc).toHaveBeenCalledWith('doc-7');
  });
});
