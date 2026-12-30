/**
 * Boot auto-sign-in (Lean): restoreCloudSession reuses the saved token on
 * restart — asserts it into the connection store and (for a local/no-doc boot)
 * stands up a REST-only provider to load the live cloud list. Expired → no
 * connect.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const {
  loadConnection,
  setToken,
  setUser,
  setHost,
  setProvider,
  setAuthenticated,
  info,
  attemptTokenRefreshOutcome,
  relayClientOpts,
  session,
  connState,
  startTokenExpirationMonitor,
  stopTokenExpirationMonitor,
  relayState,
} = vi.hoisted(() => ({
  loadConnection: vi.fn(),
  setToken: vi.fn(),
  setUser: vi.fn(),
  setHost: vi.fn(),
  setProvider: vi.fn(),
  setAuthenticated: vi.fn(),
  info: vi.fn(),
  attemptTokenRefreshOutcome: vi.fn(),
  /** Options of every RelayClient constructed, so tests can fire onUnauthorized. */
  relayClientOpts: [] as Array<{ token: () => string | undefined; onUnauthorized?: () => void }>,
  session: { epoch: 0 },
  /** Mutable connection-store state (token readable by the 401 refresh path). */
  connState: { user: null as unknown, token: null as string | null, status: 'disconnected' },
  startTokenExpirationMonitor: vi.fn(),
  stopTokenExpirationMonitor: vi.fn(),
  /** The relay document store's signed-in flag, read by the REST renewal (DSK-289). */
  relayState: { authenticated: false },
}));

vi.mock('./relayConnection', () => ({ loadConnection }));
vi.mock('./tokenRefresh', () => ({ attemptTokenRefreshOutcome, sessionEpochNow: () => session.epoch }));
vi.mock('./relayClient', () => ({
  RelayClient: class {
    constructor(private opts: { token: () => string | undefined; onUnauthorized?: () => void }) {
      relayClientOpts.push(opts);
    }
    getToken() {
      return this.opts.token();
    }
  },
}));
vi.mock('../store/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ ...connState, setToken, setUser, setHost }) },
  startTokenExpirationMonitor,
  stopTokenExpirationMonitor,
}));
vi.mock('../store/relayDocumentStore', () => ({
  useRelayDocumentStore: { getState: () => ({ ...relayState, setProvider, setAuthenticated }) },
}));
vi.mock('../store/notificationStore', () => ({
  useNotificationStore: { getState: () => ({ info }) },
}));

import { restoreCloudSession, wasRefused } from './restoreCloudSession';
import { activeWorkspaceId, clearRememberedWorkspaceId } from '../store/activeWorkspace';

const b64url = (o: unknown) =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const NOW = 1_000_000;
const future = { relayUrl: 'http://relay:9876', jwt: 'tok', jwtExpiresAt: NOW + 60_000, cloudBaseUrl: null };

describe('restoreCloudSession', () => {
  beforeEach(() => {
    [
      loadConnection,
      setToken,
      setUser,
      setHost,
      setProvider,
      setAuthenticated,
      info,
      attemptTokenRefreshOutcome,
      startTokenExpirationMonitor,
      stopTokenExpirationMonitor,
    ].forEach((m) => m.mockReset());
    relayClientOpts.length = 0;
    connState.user = null;
    connState.token = null;
    connState.status = 'disconnected';
    relayState.authenticated = false;
    clearRememberedWorkspaceId();
  });

  it("status 'none' when no connection / no token", async () => {
    loadConnection.mockResolvedValueOnce(null);
    expect(await restoreCloudSession({ proactiveList: true, now: () => NOW })).toEqual({ status: 'none' });

    loadConnection.mockResolvedValueOnce({ relayUrl: 'http://relay:9876', jwt: null, jwtExpiresAt: null });
    expect(await restoreCloudSession({ proactiveList: true, now: () => NOW })).toEqual({ status: 'none' });

    expect(setToken).not.toHaveBeenCalled();
    expect(setProvider).not.toHaveBeenCalled();
  });

  it("status 'expired' (no connect) when the token has expired", async () => {
    loadConnection.mockResolvedValueOnce({ ...future, jwtExpiresAt: NOW - 1 });

    const r = await restoreCloudSession({ proactiveList: true, now: () => NOW });

    expect(r).toEqual({ status: 'expired' });
    expect(setToken).not.toHaveBeenCalled();
    expect(setProvider).not.toHaveBeenCalled();
    expect(setAuthenticated).not.toHaveBeenCalled();
  });

  it("JP-390: recovers the workspace scope from an expired token (no connect)", async () => {
    // The token is dead (no auth), but it still names the workspace this session
    // belonged to — recover that scope so the cached relay docs stay listed.
    const jwt = `h.${b64url({ sub: 'u1', wsp: [{ id: 'ws-expired', role: 'owner' }] })}.s`;
    loadConnection.mockResolvedValueOnce({ ...future, jwt, jwtExpiresAt: NOW - 1 });

    const r = await restoreCloudSession({ proactiveList: true, now: () => NOW });

    expect(r).toEqual({ status: 'expired' });
    expect(setToken).not.toHaveBeenCalled(); // still never authenticates
    expect(activeWorkspaceId()).toBe('ws-expired'); // but the scope survives
  });

  it('restored + proactiveList: asserts token, stands up provider AND loads the live list', async () => {
    loadConnection.mockResolvedValueOnce(future);

    const r = await restoreCloudSession({ proactiveList: true, now: () => NOW });

    expect(r).toEqual({ status: 'restored' });
    expect(setToken).toHaveBeenCalledWith('tok', NOW + 60_000);
    expect(setProvider).toHaveBeenCalledTimes(1); // a REST provider was stood up
    // signed in + eager fetch (skipFetch false → fetchDocumentList)
    expect(setAuthenticated).toHaveBeenCalledWith(true, { skipFetch: false });
  });

  it('restored without proactiveList: still stands up provider (signed in) but skips the eager fetch', async () => {
    // The transfer-no-op fix: a relay-doc boot must still set authenticated +
    // provider (so isCloudSignedIn() is true and transfer works), just without
    // the eager list fetch — the WS handshake loads the list itself.
    loadConnection.mockResolvedValueOnce(future);

    const r = await restoreCloudSession({ proactiveList: false, now: () => NOW });

    expect(r).toEqual({ status: 'restored' });
    expect(setToken).toHaveBeenCalledWith('tok', NOW + 60_000);
    expect(setProvider).toHaveBeenCalledTimes(1);
    expect(setAuthenticated).toHaveBeenCalledWith(true, { skipFetch: true });
  });

  it('records the relay host so the REST list registers a real relayId (not "unknown")', async () => {
    // Without this, fetchDocumentList runs with connection.host null → every doc
    // registers as relayId 'unknown' → never matches the live relay → sync badge
    // stuck on 'idle'.
    loadConnection.mockResolvedValueOnce(future);

    await restoreCloudSession({ proactiveList: true, now: () => NOW });

    expect(setHost).toHaveBeenCalledWith({ address: 'relay:9876', url: 'http://relay:9876' });
  });

  it('populates the user from the token so identity-gated transfer works', async () => {
    // A REST-only session never gets a WS MESSAGE_AUTH_RESPONSE, so the user must
    // come from the token — else currentUser is null and the transfer no-ops.
    const b64url = (o: unknown) =>
      btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const jwt = `h.${b64url({ sub: 'user-9', wsp: [{ role: 'admin' }] })}.s`;
    loadConnection.mockResolvedValueOnce({ ...future, jwt });

    await restoreCloudSession({ proactiveList: false, now: () => NOW });

    expect(setUser).toHaveBeenCalledWith({ id: 'user-9', username: 'user-9', role: 'admin' });
  });

  it('treats a null expiry as valid (matches isTokenValid)', async () => {
    loadConnection.mockResolvedValueOnce({ ...future, jwtExpiresAt: null });

    const r = await restoreCloudSession({ proactiveList: false, now: () => NOW });

    expect(r).toEqual({ status: 'restored' });
    expect(setToken).toHaveBeenCalledWith('tok', null);
  });

  describe('REST 401 → silent refresh (JP-420)', () => {
    it('rebuilds the provider with the refreshed token instead of dropping', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      attemptTokenRefreshOutcome.mockResolvedValue('renewed');
      connState.token = 'fresh-tok';
      setProvider.mockClear();
      setAuthenticated.mockClear();

      relayClientOpts[0]!.onUnauthorized!();

      await vi.waitFor(() => expect(setProvider).toHaveBeenCalledTimes(1));
      // Rebuilt as signed-in (not dropped), no expiry prompt.
      expect(setProvider).not.toHaveBeenCalledWith(null);
      expect(setAuthenticated).toHaveBeenCalledWith(true, { skipFetch: true });
      expect(info).not.toHaveBeenCalled();
    });

    it('leaves the session alone when a switch overtook the renewal (DSK-320)', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      attemptTokenRefreshOutcome.mockResolvedValue('superseded');
      setProvider.mockClear();
      setAuthenticated.mockClear();

      relayClientOpts[0]!.onUnauthorized!();

      await vi.waitFor(() => expect(attemptTokenRefreshOutcome).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The switch stood up its own session: no rebuild on the old relay, no drop.
      expect(setProvider).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    });

    it('goes by the newest token of its own session, and after a switch by its last', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      const { token } = relayClientOpts[0]!;
      const used = ['tok', 'fresh-tok', null].map((now) => {
        connState.token = now;
        return token();
      });
      session.epoch += 1; // a sign-in or a switch
      connState.token = 'another-workspace';
      expect([...used, token()]).toEqual(['tok', 'fresh-tok', 'fresh-tok', 'fresh-tok']);
    });

    it('leaves the next session alone when the one before is refused late', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      session.epoch += 1;
      attemptTokenRefreshOutcome.mockClear();
      relayClientOpts[0]!.onUnauthorized!();
      expect(attemptTokenRefreshOutcome).not.toHaveBeenCalled();
    });

    it('drops the provider and prompts re-sign-in when refresh fails', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      attemptTokenRefreshOutcome.mockResolvedValue('failed');
      setProvider.mockClear();
      setAuthenticated.mockClear();
      connState.token = future.jwt;

      relayClientOpts[0]!.onUnauthorized!();

      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      expect(setProvider).toHaveBeenCalledWith(null);
      expect(setAuthenticated).toHaveBeenCalledWith(false);
      // Signing in with it again would only be refused again.
      expect([wasRefused(future.jwt), wasRefused('another')]).toEqual([true, false]);
    });
  });

  /**
   * DSK-289: the token's renewal ran only during a socket session, acting only
   * while its socket was authenticated. With a local document open (REST only),
   * the hour-long token lapsed unrenewed, and a lapsed token can't be renewed.
   */
  describe('a REST-only session keeps its token renewing (DSK-289)', () => {
    type MonitorOptions = {
      isActive: () => boolean;
      onTokenExpiring: () => void;
      onTokenExpired: () => void;
    };
    const monitor = (): MonitorOptions => {
      const calls = startTokenExpirationMonitor.mock.calls;
      return calls[calls.length - 1]![0] as MonitorOptions;
    };

    it('starts renewal that acts while the REST session is signed in', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });

      expect(startTokenExpirationMonitor).toHaveBeenCalledTimes(1);
      relayState.authenticated = true;
      expect(monitor().isActive()).toBe(true);
      relayState.authenticated = false;
      expect(monitor().isActive()).toBe(false);
    });

    it('renews before expiry and moves the REST provider onto the fresh token', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      attemptTokenRefreshOutcome.mockResolvedValue('renewed');
      connState.token = 'fresh-tok';
      setProvider.mockClear();

      monitor().onTokenExpiring();

      await vi.waitFor(() => expect(setProvider).toHaveBeenCalledTimes(1));
      expect(attemptTokenRefreshOutcome).toHaveBeenCalledTimes(1);
      expect(relayClientOpts).toHaveLength(2); // a new client, for the fresh token
      expect(setProvider).not.toHaveBeenCalledWith(null);
    });

    it('ends the session with the sign-in prompt when the token lapses unrenewed', async () => {
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });
      attemptTokenRefreshOutcome.mockResolvedValue('failed');

      monitor().onTokenExpired();

      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      expect(setProvider).toHaveBeenCalledWith(null);
      expect(setAuthenticated).toHaveBeenCalledWith(false);
      expect(stopTokenExpirationMonitor).toHaveBeenCalled();
    });

    it("leaves a live socket session's own renewal alone", async () => {
      connState.status = 'authenticated';
      loadConnection.mockResolvedValue(future);
      await restoreCloudSession({ proactiveList: false, now: () => NOW });

      expect(setProvider).toHaveBeenCalledTimes(1);
      expect(startTokenExpirationMonitor).not.toHaveBeenCalled();
    });
  });
});
