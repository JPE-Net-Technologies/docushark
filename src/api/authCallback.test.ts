import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the completion + persistence seams so we can assert what the callback
// hands off without starting a real collaboration session.
const completeCloudSignIn = vi.fn(async () => {});
const loadConnection = vi.fn(async () => null as unknown);
vi.mock('./completeCloudSignIn', () => ({
  completeCloudSignIn: (...args: unknown[]) => completeCloudSignIn(...(args as [])),
}));
vi.mock('./relayConnection', () => ({
  loadConnection: () => loadConnection(),
  DEFAULT_CLOUD_BASE_URL: 'https://cloud.test',
}));

const importAsNewDocument = vi.fn(async () => ({ pageId: 'p1', warnings: [] as { count?: number }[] }));
vi.mock('../services/mirrorPageService', () => ({ importAsNewDocument: (...args: unknown[]) => importAsNewDocument(...(args as [])) }));

import {
  parseAuthCallback,
  parseImportIntent,
  isAuthCallbackRoute,
  handleAuthCallbackIfPresent,
  importFromWebsite,
  AUTH_CALLBACK_ENABLED,
  AUTH_CALLBACK_PATH,
} from './authCallback';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';

describe('authCallback', () => {
  it('is enabled (docushark-web web one-click bridge is live)', () => {
    expect(AUTH_CALLBACK_ENABLED).toBe(true);
  });

  it('recognizes the callback route', () => {
    expect(isAuthCallbackRoute(AUTH_CALLBACK_PATH)).toBe(true);
    expect(isAuthCallbackRoute('/')).toBe(false);
    expect(isAuthCallbackRoute('/settings')).toBe(false);
  });

  it('parses a handoff_code from the query string', () => {
    expect(
      parseAuthCallback('https://app.docushark.app/auth/callback?handoff_code=abc123'),
    ).toEqual({ handoffCode: 'abc123', error: null, importIntent: null });
  });

  it('surfaces an error param with no handoff code', () => {
    expect(
      parseAuthCallback('https://app.docushark.app/auth/callback?error=access_denied'),
    ).toEqual({ handoffCode: null, error: 'access_denied', importIntent: null });
  });

  it('returns no handoff code for a bare callback URL', () => {
    expect(parseAuthCallback('https://app.docushark.app/auth/callback')).toEqual({
      handoffCode: null,
      error: null,
      importIntent: null,
    });
  });

  it('carries an import from the account site with the hand-off (DSK-194)', () => {
    const id = '1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d';
    expect(
      parseAuthCallback(`https://app.docushark.app/auth/callback?handoff_code=abc123&import=notion:${id}`).importIntent,
    ).toEqual({ provider: 'notion', externalId: id });
    expect(
      parseAuthCallback(`https://app.docushark.app/auth/callback?handoff_code=abc&import=notion:${id}&ws=ws-1`).importIntent,
    ).toEqual({ provider: 'notion', externalId: id, workspaceId: 'ws-1' });
    // A malformed workspace drops the import rather than running it unchecked.
    expect(
      parseAuthCallback(`https://app.docushark.app/auth/callback?handoff_code=abc&import=notion:${id}&ws=a%20b`).importIntent,
    ).toBeNull();
  });

  it('reads an import only in its strict form', () => {
    expect(parseImportIntent('notion:1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d')).toEqual({
      provider: 'notion',
      externalId: '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d',
    });
    expect(parseImportIntent(null)).toBeNull();
    expect(parseImportIntent('notion')).toBeNull(); // no id
    expect(parseImportIntent(':abc')).toBeNull(); // no provider
    expect(parseImportIntent('Notion:abc')).toBeNull(); // provider ids are lowercase
    expect(parseImportIntent('notion:abc/../x')).toBeNull();
    expect(parseImportIntent('notion:<script>')).toBeNull();
  });

  it('flags an unparseable URL', () => {
    expect(parseAuthCallback('not a url').error).toBe('invalid_callback_url');
  });

  describe('handleAuthCallbackIfPresent', () => {
    beforeEach(() => {
      completeCloudSignIn.mockClear();
      loadConnection.mockClear();
      loadConnection.mockResolvedValue(null);
      // jsdom: pushState updates window.location.{pathname,href,search}.
      window.history.pushState({}, '', '/');
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      window.history.pushState({}, '', '/');
    });

    it('is a no-op when not on the callback route', async () => {
      window.history.pushState({}, '', '/settings');
      expect(await handleAuthCallbackIfPresent()).toBeNull();
      expect(completeCloudSignIn).not.toHaveBeenCalled();
    });

    it('consumes the code and signs in with the relay URL from the response', async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        json: async () => ({ token: 'tok', expires_at: 1700, relay_url: 'https://relay.test' }),
      }));
      vi.stubGlobal('fetch', fetchMock);
      window.history.pushState({}, '', '/auth/callback?handoff_code=abc123');

      expect(await handleAuthCallbackIfPresent()).toEqual({ signedIn: true, workspaceName: null, importIntent: null });
      // Posts the code to the configured cloud origin's consume route.
      expect(fetchMock).toHaveBeenCalledWith(
        'https://cloud.test/api/v1/auth/web-handoff/consume',
        expect.objectContaining({ method: 'POST' }),
      );
      // Drives the session with the server-resolved relay URL (not a persisted
      // one — there is none for a first-time user) and ms-scaled expiry.
      expect(completeCloudSignIn).toHaveBeenCalledWith({
        relayUrl: 'https://relay.test',
        cloudBaseUrl: 'https://cloud.test',
        token: 'tok',
        expiresAt: 1700 * 1000,
      });
      // Handoff code is scrubbed from the URL.
      expect(window.location.search).toBe('');
    });

    it('says which workspace it is and what was chosen there, only once signed in', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        json: async () => ({ token: 'tok', expires_at: 1700, relay_url: 'https://relay.test', workspace_name: 'Harbour Survey' }),
      })));
      window.history.pushState({}, '', '/auth/callback?handoff_code=abc123&import=notion:abc&ws=w1');
      let signIn = () => {};
      completeCloudSignIn.mockImplementationOnce(() => new Promise<void>((resolve) => (signIn = resolve)));
      const arrived = vi.fn();
      const arrival = handleAuthCallbackIfPresent();
      void arrival.then(arrived);
      await vi.waitFor(() => expect(completeCloudSignIn).toHaveBeenCalled());
      expect(arrived).not.toHaveBeenCalled();
      signIn();
      expect(await arrival).toEqual({
        signedIn: true, workspaceName: 'Harbour Survey', importIntent: { provider: 'notion', externalId: 'abc', workspaceId: 'w1' },
      });
      // The page is brought in once the editor is up, not before.
      expect(importAsNewDocument).not.toHaveBeenCalled();
    });

    it.each([
      ['the website sent an error', '/auth/callback?error=access_denied', { ok: true, json: async () => ({}) }],
      ['there’s no code', '/auth/callback', { ok: true, json: async () => ({}) }],
      ['the code was refused', '/auth/callback?handoff_code=abc123', { ok: false, status: 400, json: async () => ({ error: 'invalid_code' }) }],
    ])('says so when it didn’t sign in: %s', async (_, url, answer) => {
      vi.stubGlobal('fetch', vi.fn(async () => answer));
      window.history.pushState({}, '', url);
      expect(await handleAuthCallbackIfPresent()).toEqual({ signedIn: false });
      expect(completeCloudSignIn).not.toHaveBeenCalled();
      expect(window.location.pathname + window.location.search).toBe('/');
    });

    it('bails without signing in when the consume payload is missing relay_url', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => ({ token: 'tok', expires_at: 1700 }) })),
      );
      window.history.pushState({}, '', '/auth/callback?handoff_code=abc123');

      expect(await handleAuthCallbackIfPresent()).toEqual({ signedIn: false });
      expect(completeCloudSignIn).not.toHaveBeenCalled();
    });

    it('consumes the route but does not sign in when the redirect carried an error', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      window.history.pushState({}, '', '/auth/callback?error=access_denied');

      expect(await handleAuthCallbackIfPresent()).toEqual({ signedIn: false });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(completeCloudSignIn).not.toHaveBeenCalled();
    });
  });

  describe('importFromWebsite', () => {
    const said = () => useNotificationStore.getState().notifications.map(({ severity, message }) => `${severity}: ${message}`);
    const page = { provider: 'notion', externalId: 'abc' };
    beforeEach(() => {
      vi.useFakeTimers();
      importAsNewDocument.mockClear();
      useNotificationStore.getState().dismissAll();
      usePersistenceStore.setState({ isAwaitingRelayLoad: false });
    });
    afterEach(() => vi.useRealTimers());

    it('makes a document of the page, without waiting for a connection that no document needs', async () => {
      await importFromWebsite(page);
      expect(importAsNewDocument).toHaveBeenCalledExactlyOnceWith('notion', 'abc');
      expect(said()).toEqual(['success: Imported "the page" as a new document']);
    });

    it.each([['once it’s there', 3_000], ['but not for ever', 60_000]])('waits for the last document to open, %s', async (_, opensAfter) => {
      usePersistenceStore.setState({ isAwaitingRelayLoad: true });
      setTimeout(() => usePersistenceStore.setState({ isAwaitingRelayLoad: false }), opensAfter);
      const done = importFromWebsite(page);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(importAsNewDocument).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(Math.min(opensAfter, 20_000));
      expect(importAsNewDocument).toHaveBeenCalledOnce();
      await done;
    });

    it('says how it went once that can be seen', async () => {
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      await importFromWebsite(page);
      importAsNewDocument.mockRejectedValueOnce(new Error('That page is gone.'));
      await importFromWebsite(page);
      expect(said()).toEqual([]);
      hidden.mockRestore();
      document.dispatchEvent(new Event('visibilitychange'));
      expect(said()).toEqual(['success: Imported "the page" as a new document', 'error: That page is gone.']);
    });

    it('says why it couldn’t, and never brings a page into another workspace', async () => {
      await importFromWebsite({ ...page, workspaceId: `not-${activeWorkspaceId()}` });
      expect(importAsNewDocument).not.toHaveBeenCalled();
      importAsNewDocument.mockRejectedValueOnce(new Error('That page is gone.'));
      await importFromWebsite(page);
      expect(said()).toEqual([expect.stringContaining('error: That page was chosen for another workspace.'), 'error: That page is gone.']);
    });
  });
});
