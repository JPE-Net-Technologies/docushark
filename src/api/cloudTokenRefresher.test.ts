// JP-420 cloud sliding-token refresher: success persists + returns ms expiry,
// a missing endpoint (404/405) is memoized for the process, transient failures
// are not, and no request fires without a usable (unexpired) token + cloud URL.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createCloudTokenRefresher,
  __resetCloudRefresherForTests,
} from './cloudTokenRefresher';
import { WebClientError, webClient } from './webClient';
import { loadConnection, saveConnection } from './relayConnection';
import { useConnectionStore } from '../store/connectionStore';
import { attemptTokenRefresh, beginSessionChange, registerTokenRefresher, __resetForTests } from './tokenRefresh';

vi.mock('./webClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./webClient')>();
  return {
    ...actual,
    webClient: { ...actual.webClient, refreshAppToken: vi.fn() },
  };
});

vi.mock('./relayConnection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./relayConnection')>();
  return {
    ...actual,
    loadConnection: vi.fn(),
    saveConnection: vi.fn().mockResolvedValue(undefined),
  };
});

const mockRefresh = vi.mocked(webClient.refreshAppToken);
const mockLoad = vi.mocked(loadConnection);
const mockSave = vi.mocked(saveConnection);

/** An unsigned relay token for an account and workspace; `tag` tells copies apart. */
function jwt(sub: string, ws: string, tag = ''): string {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${part({ alg: 'none' })}.${part({ sub, wsp: [{ id: ws, role: 'owner' }], tag })}.sig`;
}

const LIVE = jwt('user-a', 'ws-1', 'live');
const PERSISTED = jwt('user-a', 'ws-1', 'persisted');

const CONN = {
  relayUrl: 'https://relay.test',
  cloudBaseUrl: 'https://cloud.test',
  jwt: PERSISTED,
  jwtExpiresAt: Date.now() + 60 * 60_000,
  workspaceName: null,
  workspaceSlug: null,
  workspaceId: 'ws-1',
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetCloudRefresherForTests();
  __resetForTests();
  useConnectionStore.setState({ token: null, tokenExpiresAt: null });
  mockLoad.mockResolvedValue({ ...CONN });
});

describe('createCloudTokenRefresher', () => {
  it('renews, persists, and returns the fresh token with a ms expiry', async () => {
    const expSec = Math.floor(Date.now() / 1000) + 3600;
    mockRefresh.mockResolvedValue({
      token: 'fresh-token',
      expiresAt: expSec,
      relayUrl: 'https://relay.test',
      workspaceName: 'Alpha',
      workspaceSlug: 'alpha',
    });
    useConnectionStore.setState({ token: LIVE, tokenExpiresAt: Date.now() + 60_000 });

    const result = await createCloudTokenRefresher()();

    expect(result).toEqual({ token: 'fresh-token', expiresAt: expSec * 1000 });
    // Authenticated with the LIVE token, not the persisted one.
    expect(mockRefresh).toHaveBeenCalledWith({ token: LIVE });
    expect(mockSave).toHaveBeenCalledWith('https://relay.test', 'fresh-token', {
      jwtExpiresAt: expSec * 1000,
      workspaceName: 'Alpha',
      workspaceSlug: 'alpha',
    });
  });

  it('falls back to the persisted token when no live token is set', async () => {
    mockRefresh.mockResolvedValue({
      token: 't2',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      relayUrl: 'https://relay.test',
      workspaceName: null,
      workspaceSlug: null,
    });

    const result = await createCloudTokenRefresher()();
    expect(result?.token).toBe('t2');
    expect(mockRefresh).toHaveBeenCalledWith({ token: PERSISTED });
  });

  /** Renew, letting `change` happen while the request is out. */
  function renewWhile(change: () => void) {
    mockRefresh.mockImplementation(async () => {
      change();
      return { token: 'fresh', expiresAt: 1, relayUrl: 'https://relay.test', workspaceName: null, workspaceSlug: null };
    });
  }
  const saving = (token: string | null) => () => void mockLoad.mockResolvedValue({ ...CONN, jwt: token });

  describe('what changed while the request ran (DSK-320)', () => {
    beforeEach(() => {
      useConnectionStore.setState({ token: LIVE, tokenExpiresAt: Date.now() + 60_000 });
    });

    it('a sign-in under way in this tab when the renewal answers: never saved', async () => {
      renewWhile(() => beginSessionChange());
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockSave).not.toHaveBeenCalled();
    });

    it('a sign-out while the saved connection loads: never saved', async () => {
      mockLoad.mockImplementation(async () => {
        useConnectionStore.setState({ token: null });
        return { ...CONN };
      });
      renewWhile(() => {});
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockRefresh).toHaveBeenCalledWith({ token: LIVE });
      expect(mockSave).not.toHaveBeenCalled();
    });

    it('this tab signed out or in: returned for the seam to judge, never saved', async () => {
      renewWhile(() => useConnectionStore.setState({ token: null }));
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockSave).not.toHaveBeenCalled();
    });

    // Tabs don't coordinate (before this change too): what another tab saved
    // meanwhile is overwritten. Ending every tab on a sign-out takes the
    // server's session (DSK-319); inferring it here from the saved record let
    // one tab's failure end every tab.
    it.each([
      ['signed out', null],
      ['switched workspace', jwt('user-a', 'ws-2')],
      ['signed in as someone else', jwt('user-b', 'ws-1')],
    ])('another tab %s meanwhile: this tab keeps and saves its renewal', async (_, other) => {
      renewWhile(saving(other));
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockSave).toHaveBeenCalledTimes(1);
    });

    it('another tab renewed the same session: saved anyway, last write wins', async () => {
      renewWhile(saving(jwt('user-a', 'ws-1', 'other-tab')));
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockSave).toHaveBeenCalledWith('https://relay.test', 'fresh', expect.anything());
    });

    it('a tab whose token was never the saved one still saves (the other tab may have closed)', async () => {
      mockLoad.mockResolvedValue({ ...CONN, jwt: jwt('user-a', 'ws-1', 'closed-tab') });
      renewWhile(() => {});
      expect((await createCloudTokenRefresher()())?.token).toBe('fresh');
      expect(mockSave).toHaveBeenCalledTimes(1);
    });

    it('two tabs renewing together both keep their renewal: nobody is dropped', async () => {
      registerTokenRefresher(createCloudTokenRefresher());
      renewWhile(saving(jwt('user-a', 'ws-1', 'other-tab')));
      expect(await attemptTokenRefresh()).toBe(true);
      expect(useConnectionStore.getState().token).toBe('fresh');
    });

    it('a switch in this tab while a renewal is out keeps the new workspace', async () => {
      const next = jwt('user-a', 'ws-2', 'switched');
      registerTokenRefresher(createCloudTokenRefresher());
      renewWhile(() => {
        useConnectionStore.setState({ token: next, tokenExpiresAt: Date.now() + 60_000 });
        void mockLoad.mockResolvedValue({ ...CONN, jwt: next });
      });
      expect(await attemptTokenRefresh()).toBe(true);
      expect(useConnectionStore.getState().token).toBe(next);
      expect(mockSave).not.toHaveBeenCalled();
    });
  });

  it('memoizes a missing endpoint (404) and never re-probes', async () => {
    mockRefresh.mockRejectedValue(new WebClientError(404, 'http_404'));
    const refresher = createCloudTokenRefresher();

    expect(await refresher()).toBeNull();
    expect(await refresher()).toBeNull();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('does NOT memoize transient failures (401/500/network)', async () => {
    mockRefresh.mockRejectedValue(new WebClientError(500, 'http_500'));
    const refresher = createCloudTokenRefresher();

    expect(await refresher()).toBeNull();
    expect(await refresher()).toBeNull();
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it('bails without a cloud base URL', async () => {
    mockLoad.mockResolvedValue({ ...CONN, cloudBaseUrl: null });
    expect(await createCloudTokenRefresher()()).toBeNull();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('bails without any token', async () => {
    mockLoad.mockResolvedValue({ ...CONN, jwt: null });
    expect(await createCloudTokenRefresher()()).toBeNull();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('bails on an already-expired token (server would 401 anyway)', async () => {
    mockLoad.mockResolvedValue({ ...CONN, jwtExpiresAt: Date.now() - 1000 });
    expect(await createCloudTokenRefresher()()).toBeNull();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});
