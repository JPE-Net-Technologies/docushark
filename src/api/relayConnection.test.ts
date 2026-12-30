import { describe, it, expect, beforeEach } from 'vitest';
import {
  loadConnection,
  saveConnection,
  clearJwt,
  clearConnection,
  __resetMigrationForTests,
  workspaceNamed,
} from './relayConnection';
import * as secureKvStore from '../platform/secureKvStore';

const LEGACY_KEY = 'docushark-relay-connection';

describe('relayConnection', () => {
  beforeEach(() => {
    localStorage.clear();
    secureKvStore.__resetForTests();
    __resetMigrationForTests();
  });

  it('returns null when no entry is present', async () => {
    expect(await loadConnection()).toBeNull();
  });

  it('round-trips url + jwt', async () => {
    await saveConnection('http://relay.example:9876', 'JWT-1');
    expect(await loadConnection()).toEqual({
      relayUrl: 'http://relay.example:9876',
      cloudBaseUrl: null,
      jwt: 'JWT-1',
      jwtExpiresAt: null,
      workspaceName: null,
      workspaceSlug: null,
      workspaceId: null,
    });
  });

  it('persists URL with a null jwt', async () => {
    await saveConnection('http://relay.example:9876', null);
    expect(await loadConnection()).toEqual({
      relayUrl: 'http://relay.example:9876',
      cloudBaseUrl: null,
      jwt: null,
      jwtExpiresAt: null,
      workspaceName: null,
      workspaceSlug: null,
      workspaceId: null,
    });
  });

  it('persists and preserves cloudBaseUrl + jwtExpiresAt', async () => {
    await saveConnection('http://relay.example:9876', 'JWT-1', {
      cloudBaseUrl: 'http://web.example:3000',
      jwtExpiresAt: 1234,
    });
    expect(await loadConnection()).toEqual({
      relayUrl: 'http://relay.example:9876',
      cloudBaseUrl: 'http://web.example:3000',
      jwt: 'JWT-1',
      jwtExpiresAt: 1234,
      workspaceName: null,
      workspaceSlug: null,
      workspaceId: null,
    });

    // A later token-only save keeps the previously persisted cloud URL.
    await saveConnection('http://relay.example:9876', 'JWT-2');
    expect((await loadConnection())?.cloudBaseUrl).toBe('http://web.example:3000');
  });

  it('persists and preserves workspace name + slug (JP-343)', async () => {
    await saveConnection('http://relay.example:9876', 'JWT-1', {
      cloudBaseUrl: 'http://web.example:3000',
      jwtExpiresAt: 1234,
      workspaceName: 'JP-Net Research',
      workspaceSlug: 'jp-net-research',
    });
    const saved = await loadConnection();
    expect(saved?.workspaceName).toBe('JP-Net Research');
    expect(saved?.workspaceSlug).toBe('jp-net-research');

    // A later save that omits them (e.g. cached-key reuse) keeps the prior values.
    await saveConnection('http://relay.example:9876', 'JWT-2');
    const after = await loadConnection();
    expect(after?.workspaceName).toBe('JP-Net Research');
    expect(after?.workspaceSlug).toBe('jp-net-research');
  });

  it('never pairs a workspace’s token with what another is called', async () => {
    const url = 'http://relay.example:9876';
    const tokenOf = (id: string) => `x.${btoa(JSON.stringify({ wsp: [{ id }] }))}.x`;
    const named = async () => {
      const { workspaceName, workspaceSlug, workspaceId } = (await loadConnection())!;
      return [workspaceName, workspaceSlug, workspaceId];
    };
    await saveConnection(url, tokenOf('b'), { workspaceName: 'North Pier', workspaceSlug: 'pier' });
    await saveConnection(url, null); // between two sessions it's still known whose name it is
    expect(await named()).toEqual(['North Pier', 'pier', 'b']);
    await saveConnection(url, tokenOf('b'));
    expect(await named()).toEqual(['North Pier', 'pier', 'b']);
    await saveConnection(url, null);
    await saveConnection(url, tokenOf('a'));
    expect(await named()).toEqual([null, null, 'a']);

    // This tab has been in it before, whatever another one did since.
    await saveConnection(url, tokenOf('b'));
    expect(await named()).toEqual(['North Pier', 'pier', 'b']);

    // Saved by a version that didn't say whose name it is: its token does.
    await secureKvStore.setItem(LEGACY_KEY, JSON.stringify({ relayUrl: url, jwt: tokenOf('c'), workspaceName: 'Tidewater' }));
    expect(await named()).toEqual(['Tidewater', null, 'c']);
    expect(workspaceNamed('c')).toEqual({ name: 'Tidewater', slug: null });
    await saveConnection(url, tokenOf('a'));
    expect(await named()).toEqual([null, null, 'a']);
  });

  it('remembers what the workspaces are called that this tab has been in, whatever another tab saves', async () => {
    const url = 'http://relay.example:9876';
    const tokenOf = (id: string) => `x.${btoa(JSON.stringify({ wsp: [{ id }] }))}.x`;
    const anotherTabSaves = (id: string, workspaceName: string | null) =>
      secureKvStore.setItem(LEGACY_KEY, JSON.stringify({ relayUrl: url, jwt: tokenOf(id), workspaceId: id, workspaceName }));
    // One it has read.
    await anotherTabSaves('dock', 'Dry Dock');
    await loadConnection();
    await anotherTabSaves('else', 'Elsewhere');
    expect(workspaceNamed('dock')).toEqual({ name: 'Dry Dock', slug: null });
    // One it saved itself, and never read.
    await saveConnection(url, tokenOf('shore'), { workspaceName: 'Foreshore', workspaceSlug: 'shore' });
    await anotherTabSaves('shore', null);
    expect(workspaceNamed('shore')).toEqual({ name: 'Foreshore', slug: 'shore' });
    // A record without a name doesn't say it has none.
    await loadConnection();
    expect(workspaceNamed('shore')).toEqual({ name: 'Foreshore', slug: 'shore' });
    // One that's called something else by now.
    await anotherTabSaves('shore', 'Foreshore East');
    await loadConnection();
    expect(workspaceNamed('shore')).toEqual({ name: 'Foreshore East', slug: null });
  });

  it('goes by what it knows when a version that didn’t say whose name it is leaves another one', async () => {
    const url = 'http://relay.example:9876';
    const token = `x.${btoa(JSON.stringify({ wsp: [{ id: 'quay' }] }))}.x`;
    await saveConnection(url, token, { workspaceName: 'Old Quay', workspaceSlug: 'quay' });
    // It kept the name it found there with the token it had.
    await secureKvStore.setItem(LEGACY_KEY, JSON.stringify({ relayUrl: url, jwt: token, workspaceName: 'North Pier', workspaceSlug: 'pier' }));
    await loadConnection();
    expect(workspaceNamed('quay')).toEqual({ name: 'Old Quay', slug: 'quay' });
    await saveConnection(url, token);
    expect(await loadConnection()).toMatchObject({ workspaceId: 'quay', workspaceName: 'Old Quay', workspaceSlug: 'quay' });
    expect(workspaceNamed('quay')).toEqual({ name: 'Old Quay', slug: 'quay' });
  });

  it('clearJwt keeps the URLs but drops the token + expiry + workspace identity', async () => {
    await saveConnection('http://relay.example:9876', 'JWT-1', {
      cloudBaseUrl: 'http://web.example:3000',
      jwtExpiresAt: 1234,
      workspaceName: 'JP-Net Research',
      workspaceSlug: 'jp-net-research',
    });
    await clearJwt();
    expect(await loadConnection()).toEqual({
      relayUrl: 'http://relay.example:9876',
      cloudBaseUrl: 'http://web.example:3000',
      jwt: null,
      jwtExpiresAt: null,
      workspaceName: null,
      workspaceSlug: null,
      workspaceId: null,
    });
  });

  it('clearConnection removes the entry entirely', async () => {
    await saveConnection('http://relay.example:9876', 'JWT-1');
    await clearConnection();
    expect(await loadConnection()).toBeNull();
  });

  it('treats malformed JSON as missing', async () => {
    await secureKvStore.setItem(LEGACY_KEY, 'not json');
    expect(await loadConnection()).toBeNull();
  });

  it('rejects entries with a non-string relayUrl', async () => {
    await secureKvStore.setItem(LEGACY_KEY, JSON.stringify({ relayUrl: 42, jwt: 'x' }));
    expect(await loadConnection()).toBeNull();
  });

  describe('legacy localStorage → secureStore migration', () => {
    it('moves a legacy record into the new store and removes the localStorage copy', async () => {
      const record = {
        relayUrl: 'http://relay.example:9876',
        cloudBaseUrl: 'http://web.example:3000',
        jwt: 'LEGACY-JWT',
        jwtExpiresAt: 9999,
      };
      localStorage.setItem(LEGACY_KEY, JSON.stringify(record));

      // First read migrates: returns the record (workspace fields default to null
      // — a pre-JP-343 record simply lacks them) and clears the legacy key.
      const migrated = { ...record, workspaceName: null, workspaceSlug: null, workspaceId: null };
      expect(await loadConnection()).toEqual(migrated);
      expect(localStorage.getItem(LEGACY_KEY)).toBeNull();

      // The value now lives in the new store (re-arm migration to prove the
      // second read doesn't depend on the legacy copy).
      __resetMigrationForTests();
      expect(await loadConnection()).toEqual(migrated);
    });

    it('does not clobber a value already in the new store', async () => {
      await saveConnection('http://relay.example:9876', 'NEW-JWT');
      localStorage.setItem(LEGACY_KEY, JSON.stringify({ relayUrl: 'http://stale', jwt: 'OLD' }));
      __resetMigrationForTests();
      expect((await loadConnection())?.jwt).toBe('NEW-JWT');
    });
  });
});
