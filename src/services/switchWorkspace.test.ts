import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  getWorkspaceToken: vi.fn(),
  // Mirror production: after sign-in the active workspace is the target (the
  // new token's wsp[0].id). Keeps the contract-check console quiet + faithful.
  completeCloudSignIn: vi.fn(async () => {
    h.activeWorkspaceId.mockReturnValue('ws-target');
  }),
  leaveDocument: vi.fn(),
  newDocument: vi.fn(),
  activeWorkspaceId: vi.fn(() => 'ws-current'),
  openWorkspaceDocumentId: vi.fn(() => null as string | null),
}));

vi.mock('../api/webClient', () => ({ webClient: { getWorkspaceToken: h.getWorkspaceToken } }));
vi.mock('../api/completeCloudSignIn', () => ({ completeCloudSignIn: h.completeCloudSignIn }));
vi.mock('../api/relayConnection', () => ({
  loadConnection: vi.fn(async () => ({ cloudBaseUrl: 'http://web:3000' })),
  DEFAULT_CLOUD_BASE_URL: 'http://default:3000',
}));
vi.mock('../store/activeWorkspace', () => ({
  activeWorkspaceId: h.activeWorkspaceId,
  DEFAULT_WORKSPACE_ID: 'default',
}));
vi.mock('../collaboration/collaborationStore', () => ({
  useCollaborationStore: { getState: () => ({ leaveDocument: h.leaveDocument }) },
}));
vi.mock('../store/persistenceStore', () => ({
  usePersistenceStore: { getState: () => ({ newDocument: h.newDocument }) },
  openWorkspaceDocumentId: h.openWorkspaceDocumentId,
}));

import { switchWorkspace } from './switchWorkspace';

describe('switchWorkspace', () => {
  beforeEach(() => {
    Object.values(h).forEach((v) => typeof v === 'object' || (v as ReturnType<typeof vi.fn>).mockClear?.());
    h.activeWorkspaceId.mockReturnValue('ws-current');
    h.openWorkspaceDocumentId.mockReturnValue(null);
    h.getWorkspaceToken.mockResolvedValue({
      token: 'new.jwt', expiresAt: 1_700_000_000, relayUrl: 'https://relay-b', workspaceName: 'B', workspaceSlug: 'b',
    });
  });

  it('is a no-op when the target is already active', async () => {
    await switchWorkspace('ws-current');
    expect(h.getWorkspaceToken).not.toHaveBeenCalled();
    expect(h.leaveDocument).not.toHaveBeenCalled();
    expect(h.completeCloudSignIn).not.toHaveBeenCalled();
  });

  it('re-scopes the token, tears down the session, then stands up the target (expiry → ms)', async () => {
    await switchWorkspace('ws-target');

    expect(h.getWorkspaceToken).toHaveBeenCalledWith('ws-target');
    expect(h.leaveDocument).toHaveBeenCalledTimes(1);
    expect(h.completeCloudSignIn).toHaveBeenCalledWith(
      expect.objectContaining({
        relayUrl: 'https://relay-b',
        token: 'new.jwt',
        expiresAt: 1_700_000_000_000, // seconds → ms
        workspaceName: 'B',
      }),
    );
  });

  it('gets the token BEFORE tearing down (a token failure leaves the session intact)', async () => {
    h.getWorkspaceToken.mockRejectedValueOnce(new Error('network'));
    await expect(switchWorkspace('ws-target')).rejects.toThrow('network');
    expect(h.leaveDocument).not.toHaveBeenCalled();
    expect(h.completeCloudSignIn).not.toHaveBeenCalled();
  });

  it('resets the editor to a blank doc when leaving a relay doc open', async () => {
    h.openWorkspaceDocumentId.mockReturnValue('doc-1');
    await switchWorkspace('ws-target');
    expect(h.newDocument).toHaveBeenCalledTimes(1);
  });

  it('closes the document before its session ends, so a waiting edit is saved into it (DSK-320)', async () => {
    h.openWorkspaceDocumentId.mockReturnValue('doc-1');
    await switchWorkspace('ws-target');
    const [closed] = h.newDocument.mock.invocationCallOrder;
    expect(closed).toBeLessThan(h.leaveDocument.mock.invocationCallOrder[0]!);
    expect(closed).toBeLessThan(h.completeCloudSignIn.mock.invocationCallOrder[0]!);
  });

  it('leaves a local document open', async () => {
    await switchWorkspace('ws-target');
    expect(h.newDocument).not.toHaveBeenCalled();
  });
});
