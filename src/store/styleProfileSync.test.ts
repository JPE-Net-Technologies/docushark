/**
 * styleProfileSync (JP-301) — the registry push/pull seam.
 *
 * Mocks the relay-facing deps and uses the REAL styleProfileStore, mirroring
 * `collectionSync.test.ts`. The cases here pin the behaviours that are easy to
 * regress and expensive to notice: local profiles never leaving the device, a
 * refresh not eating an in-flight create, and a quota refusal reaching the user
 * instead of being swallowed as a best-effort miss.
 */

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

vi.mock('./relayDocumentStore', () => ({
  getDocProvider: vi.fn(),
  isCloudSignedIn: vi.fn(() => true),
}));
vi.mock('./notificationStore', () => ({
  useNotificationStore: { getState: vi.fn() },
}));

import {
  pushStyleProfile,
  removeStyleProfile,
  pullStyleProfiles,
  ensureStyleProfilesHydrated,
  toRelayDef,
  fromRelayDef,
} from './styleProfileSync';
import { useConnectionStore } from './connectionStore';
import { useStyleProfileStore, seedProfiles, type StyleProfile } from './styleProfileStore';
import { getDocProvider, isCloudSignedIn } from './relayDocumentStore';
import { useNotificationStore } from './notificationStore';
import { RelayError, VersionConflictError, type RelayStyleProfileDef } from '../api/relayClient';
import { leaveWorkspaceProfiles } from './workspaceStyleProfiles';

const getDocProviderMock = getDocProvider as unknown as Mock;
const authedMock = isCloudSignedIn as unknown as Mock;
const notifyGetState = useNotificationStore.getState as unknown as Mock;
const errorSpy = vi.fn();

function profile(id: string, scope: 'local' | 'workspace', name = id): StyleProfile {
  return {
    id,
    name,
    properties: { fill: '#111', stroke: '#222', strokeWidth: 2, opacity: 1 },
    createdAt: 1,
    favorite: false,
    scope,
  };
}

function makeProvider(defs: RelayStyleProfileDef[], version: number | null = 1) {
  return {
    getStyleProfiles: vi.fn(
      async (): Promise<{ profiles: RelayStyleProfileDef[]; version?: number }> => ({
        profiles: defs.map((d) => ({ ...d })),
        ...(version !== null ? { version } : {}),
      }),
    ),
    setStyleProfiles: vi.fn(
      async (_defs: RelayStyleProfileDef[], _expectedVersion?: number): Promise<void> => {},
    ),
  };
}

function setProfiles(profiles: StyleProfile[]): void {
  useStyleProfileStore.setState({ profiles: seedProfiles(profiles, []), favoriteDefaultIds: [] });
}

/** User (non-built-in) profiles currently in the store. */
function userProfiles(): StyleProfile[] {
  return useStyleProfileStore.getState().profiles.filter((p) => !p.id.startsWith('default-'));
}

beforeEach(() => {
  vi.clearAllMocks();
  leaveWorkspaceProfiles();
  authedMock.mockReturnValue(true);
  notifyGetState.mockReturnValue({ error: errorSpy, warning: vi.fn(), success: vi.fn() });
  setProfiles([]);
});

describe('wire mapping', () => {
  it('round-trips a profile through the wire shape', () => {
    const original: StyleProfile = {
      ...profile('a', 'workspace', 'Dark Neon'),
      favorite: true,
      collectionIds: ['acme'],
    };
    expect(fromRelayDef(toRelayDef(original))).toEqual(original);
  });

  it('stamps workspace scope onto anything arriving from the relay', () => {
    // Everything in the registry is workspace-scoped by definition; scope is a
    // client concept and is never sent.
    const def: RelayStyleProfileDef = {
      id: 'a',
      name: 'A',
      properties: { fill: null, stroke: null, strokeWidth: 1, opacity: 1 },
      createdAt: 2,
    };
    expect(fromRelayDef(def).scope).toBe('workspace');
    expect(toRelayDef(profile('a', 'workspace'))).not.toHaveProperty('scope');
  });

  it('omits empty optional fields rather than sending noise', () => {
    const def = toRelayDef(profile('a', 'workspace'));
    expect(def).not.toHaveProperty('favorite');
    expect(def).not.toHaveProperty('collectionIds');
  });
});

describe('push', () => {
  it('sends only workspace-scoped profiles — local ones never leave the device', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('local-1', 'local'), profile('ws-1', 'workspace')]);

    await pushStyleProfile('local-1');
    await pushStyleProfile('ws-1');

    expect(provider.setStyleProfiles).toHaveBeenCalledTimes(1);
    const [sent] = provider.setStyleProfiles.mock.calls[0] as [RelayStyleProfileDef[]];
    expect(sent.map((d) => d.id)).toEqual(['ws-1']);
  });

  it('never sends built-in defaults', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('default-blue');
    await pushStyleProfile('ws-1');

    expect(provider.setStyleProfiles).toHaveBeenCalledTimes(1);
    const [sent] = provider.setStyleProfiles.mock.calls[0] as [RelayStyleProfileDef[]];
    expect(sent.map((d) => d.id)).toEqual(['ws-1']);
  });

  it('carries the fetched version as expectedVersion', async () => {
    const provider = makeProvider([], 7);
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('ws-1');

    expect(provider.setStyleProfiles.mock.calls[0]?.[1]).toBe(7);
  });

  it('rebases exactly once on a version conflict', async () => {
    const provider = makeProvider([], 1);
    provider.setStyleProfiles
      .mockRejectedValueOnce(new VersionConflictError('/api/v1/style-profiles', 2))
      .mockResolvedValueOnce(undefined);
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('ws-1');

    expect(provider.getStyleProfiles).toHaveBeenCalledTimes(2);
    expect(provider.setStyleProfiles).toHaveBeenCalledTimes(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('tells the user when a push is refused for quota, rather than failing silently', async () => {
    // A 507 means the styles genuinely did not save. Swallowing it would leave
    // someone believing hours of tuning is backed up when it is not.
    const provider = makeProvider([], 1);
    provider.setStyleProfiles.mockRejectedValue(
      new RelayError(507, '/api/v1/style-profiles', 'workspace storage quota exceeded'),
    );
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('ws-1');

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toMatch(/out of storage/i);
  });

  it('stays quiet on a transient failure', async () => {
    const provider = makeProvider([], 1);
    provider.setStyleProfiles.mockRejectedValue(new Error('network down'));
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('ws-1');

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('sends nothing for somebody who only views the workspace', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-1', 'workspace')]);
    useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role: 'viewer' } });
    await pushStyleProfile('ws-1');
    expect(provider.setStyleProfiles).not.toHaveBeenCalled();
    useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role: 'member' } });
    await pushStyleProfile('ws-1');
    expect(provider.setStyleProfiles).toHaveBeenCalledTimes(1);
    useConnectionStore.setState({ user: null });
  });

  it('is a no-op when signed out', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    authedMock.mockReturnValue(false);
    setProfiles([profile('ws-1', 'workspace')]);

    await pushStyleProfile('ws-1');

    expect(provider.setStyleProfiles).not.toHaveBeenCalled();
  });
});

describe('pull', () => {
  it('replaces the workspace slice and leaves local profiles alone', async () => {
    getDocProviderMock.mockReturnValue(
      makeProvider([
        {
          id: 'remote-1',
          name: 'Remote',
          properties: { fill: '#abc', stroke: null, strokeWidth: 1, opacity: 1 },
          createdAt: 3,
        },
      ]),
    );
    setProfiles([profile('local-1', 'local'), profile('stale-ws', 'workspace')]);

    await pullStyleProfiles();

    const ids = userProfiles().map((p) => p.id).sort();
    expect(ids).toEqual(['local-1', 'remote-1']);
    expect(userProfiles().find((p) => p.id === 'remote-1')?.scope).toBe('workspace');
  });

  it("does not erase a create whose push hasn't landed yet", async () => {
    // The JP-424 lesson, ported: a refresh that raced an in-flight create used
    // to read "absent from the relay" as "deleted" and drop a brand-new item.
    const provider = makeProvider([], 1);
    provider.setStyleProfiles.mockRejectedValue(new Error('network down'));
    getDocProviderMock.mockReturnValue(provider);
    setProfiles([profile('ws-new', 'workspace')]);

    await pushStyleProfile('ws-new'); // fails → stays unsent
    await pullStyleProfiles(); // relay returns an empty set

    expect(userProfiles().map((p) => p.id)).toContain('ws-new');
  });

  it('is a no-op when signed out', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);
    authedMock.mockReturnValue(false);
    setProfiles([profile('local-1', 'local')]);

    await pullStyleProfiles();

    expect(provider.getStyleProfiles).not.toHaveBeenCalled();
    expect(userProfiles().map((p) => p.id)).toEqual(['local-1']);
  });
});

describe('hydration', () => {
  it('pulls once per workspace connection, not on every list fetch', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);

    await ensureStyleProfilesHydrated();
    await ensureStyleProfilesHydrated();
    await ensureStyleProfilesHydrated();

    expect(provider.getStyleProfiles).toHaveBeenCalledTimes(1);
  });

  it('hydrates again after leaving the workspace', async () => {
    const provider = makeProvider([]);
    getDocProviderMock.mockReturnValue(provider);

    await ensureStyleProfilesHydrated();
    leaveWorkspaceProfiles();
    await ensureStyleProfilesHydrated();

    expect(provider.getStyleProfiles).toHaveBeenCalledTimes(2);
  });
});

/** The workspace's list as the relay keeps it: a write made from an older one is refused. */
function makeWorkspace(...ids: string[]) {
  const kept = { list: ids.map((id) => toRelayDef(profile(id, 'workspace'))), version: 1 };
  /** What goes wrong with the next writes, or happens just before them. */
  const next: Array<() => void> = [];
  const provider = {
    getStyleProfiles: vi.fn(async () => ({ profiles: structuredClone(kept.list), version: kept.version })),
    setStyleProfiles: vi.fn(async (defs: RelayStyleProfileDef[], expected?: number) => {
      next.shift()?.();
      if (expected !== kept.version) throw new VersionConflictError('/api/v1/style-profiles', kept.version);
      kept.list = structuredClone(defs);
      kept.version += 1;
    }),
  };
  return {
    provider,
    next,
    names: () => kept.list.map((d) => d.name),
    /** Somebody else changes the list. */
    colleague(change: (list: RelayStyleProfileDef[]) => RelayStyleProfileDef[]) {
      kept.list = change(kept.list);
      kept.version += 1;
    },
  };
}

const def = (id: string, name = id) => toRelayDef(profile(id, 'workspace', name));
const shown = () => userProfiles().filter((p) => p.scope === 'workspace').map((p) => p.name);
const noConnection = () => {
  throw new Error('network down');
};
const noStorageLeft = () => {
  throw new RelayError(507, '/api/v1/style-profiles', 'workspace storage quota exceeded');
};
/** As the actions do: the change here, then what's sent of it. */
const rename = (id: string, name: string) => {
  useStyleProfileStore.getState().renameProfile(id, name);
  return pushStyleProfile(id);
};
const remove = (id: string) => {
  useStyleProfileStore.getState().deleteProfile(id);
  return removeStyleProfile(id);
};

describe('one change at a time', () => {
  /** This device has read A and B; since then a colleague saved C, ahead of them. */
  async function withAColleaguesStyle() {
    const workspace = makeWorkspace('A', 'B');
    getDocProviderMock.mockReturnValue(workspace.provider);
    await ensureStyleProfilesHydrated();
    workspace.colleague((list) => [def('C'), ...list]);
    return workspace;
  }

  it('a changed style takes its place, and the rest stays as it is', async () => {
    const workspace = await withAColleaguesStyle();
    await rename('A', 'A2');
    expect(workspace.names()).toEqual(['C', 'A2', 'B']);
  });

  it('a new one joins the list', async () => {
    const workspace = await withAColleaguesStyle();
    setProfiles([...userProfiles(), profile('New', 'workspace')]);
    await pushStyleProfile('New');
    expect(workspace.names()).toEqual(['C', 'A', 'B', 'New']);
  });

  it('a deleted one is taken out, and no other', async () => {
    const workspace = await withAColleaguesStyle();
    await remove('A');
    expect(workspace.names()).toEqual(['C', 'B']);
  });

  it('one that isn’t somebody’s to make isn’t kept for later', async () => {
    const as = (role: string) => useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role } });
    const workspace = await withAColleaguesStyle();
    as('viewer');
    await remove('A');
    as('member');
    await rename('B', 'B2');
    useConnectionStore.setState({ user: null });
    expect(workspace.names()).toEqual(['C', 'A', 'B2']);
  });

  it('a colleague who saves in between keeps theirs', async () => {
    const workspace = await withAColleaguesStyle();
    workspace.next.push(() => workspace.colleague((list) => [...list, def('D')]));
    await rename('B', 'B2');
    expect(workspace.names()).toEqual(['C', 'A', 'B2', 'D']);
    expect(workspace.provider.setStyleProfiles).toHaveBeenCalledTimes(2);
  });

  it('changes made at once all arrive', async () => {
    const workspace = await withAColleaguesStyle();
    await Promise.all([rename('A', 'A2'), rename('A', 'A3'), remove('B')]);
    expect(workspace.names()).toEqual(['C', 'A3']);
    expect(workspace.provider.setStyleProfiles).toHaveBeenCalledTimes(1);
  });

  it('one made while another is being written arrives too', async () => {
    const workspace = await withAColleaguesStyle();
    let second: Promise<void> | undefined;
    workspace.next.push(() => { second = rename('A', 'A3'); });
    await rename('A', 'A2');
    await second;
    expect(workspace.names()).toEqual(['C', 'A3', 'B']);
  });
});

describe('a change that didn’t arrive', () => {
  async function readFrom(...ids: string[]) {
    const workspace = makeWorkspace(...ids);
    getDocProviderMock.mockReturnValue(workspace.provider);
    await ensureStyleProfilesHydrated();
    return workspace;
  }

  it('goes with the next one', async () => {
    const workspace = await readFrom('A', 'B', 'C');
    workspace.next.push(noConnection, noConnection);
    await rename('A', 'A2');
    await remove('B');
    expect(workspace.names()).toEqual(['A', 'B', 'C']);
    await rename('C', 'C2');
    expect(workspace.names()).toEqual(['A2', 'C2']);
  });

  it('is given up when the list is read again, and shown as it is', async () => {
    const workspace = await readFrom('A', 'B', 'C');
    workspace.next.push(noConnection, noConnection);
    await rename('A', 'A2');
    await remove('B');
    workspace.colleague((list) => list.map((d) => (d.id === 'A' ? def('A', 'A by Eve') : d)));
    await pullStyleProfiles();
    expect(shown()).toEqual(['A by Eve', 'B', 'C']);
    await rename('C', 'C2');
    expect(workspace.names()).toEqual(['A by Eve', 'B', 'C2']);
  });

  it('for lack of storage says so, and a new style stays until there’s room', async () => {
    const workspace = await readFrom('A');
    setProfiles([...userProfiles(), profile('New', 'workspace')]);
    workspace.next.push(noStorageLeft);
    await pushStyleProfile('New');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    await pullStyleProfiles();
    expect(shown()).toEqual(['A', 'New']);
    await rename('A', 'A2');
    expect(workspace.names()).toEqual(['A2', 'New']);
  });

  it('because the list was still being read isn’t undone by that', async () => {
    const workspace = await readFrom('A', 'B');
    const reading = pullStyleProfiles();
    await Promise.all([rename('A', 'A2'), remove('B'), reading]);
    expect(shown()).toEqual(['A2']);
    expect(workspace.names()).toEqual(['A2']);
  });
});

describe('another workspace', () => {
  const signInTo = (workspaceId: string) =>
    useConnectionStore.setState({ token: `x.${btoa(JSON.stringify({ sub: 'dev', wsp: [{ id: workspaceId, role: 'member' }] }))}.x` });
  const a = () => makeWorkspace('A1', 'A2');
  const b = () => makeWorkspace('B1', 'B2');

  beforeEach(() => {
    signInTo('ws-a');
    return () => useConnectionStore.setState({ token: null });
  });

  it('is read, and the last one’s styles go, however the app came to it', async () => {
    getDocProviderMock.mockReturnValue(a().provider);
    await ensureStyleProfilesHydrated();
    setProfiles([...userProfiles(), profile('Mine', 'local')]);
    // As when another tab signed in to it: nobody says so here.
    signInTo('ws-b');
    const { provider } = b();
    provider.getStyleProfiles.mockRejectedValueOnce(new Error('network down'));
    getDocProviderMock.mockReturnValue(provider);
    await ensureStyleProfilesHydrated();
    expect(userProfiles().map((p) => p.name)).toEqual(['Mine']);
    await pullStyleProfiles();
    expect(shown()).toEqual(['B1', 'B2']);
  });

  it('gets nothing of the last one’s: not a style, nor a change that didn’t arrive there', async () => {
    const last = a();
    getDocProviderMock.mockReturnValue(last.provider);
    await ensureStyleProfilesHydrated();
    last.next.push(noConnection);
    await rename('A1', 'A1 renamed');
    signInTo('ws-b');
    const workspace = b();
    getDocProviderMock.mockReturnValue(workspace.provider);
    await rename('A2', 'A2 renamed');
    setProfiles([...userProfiles(), profile('New', 'workspace')]);
    await pushStyleProfile('New');
    expect(workspace.names()).toEqual(['B1', 'B2', 'New']);
  });

  /** In A, with the next read of its list held up until `answer`. */
  async function inAWithAReadUnderWay() {
    const { provider, names } = a();
    getDocProviderMock.mockReturnValue(provider);
    await ensureStyleProfilesHydrated();
    const read = provider.getStyleProfiles.getMockImplementation()!;
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      provider.getStyleProfiles.mockImplementationOnce(async () => {
        const list = await read();
        await new Promise<void>((go) => { answer = go; resolve(); });
        return list;
      });
    });
    const reading = pullStyleProfiles();
    await asked;
    return { names, reading, answer };
  }

  it('isn’t shown what the last one answers late', async () => {
    const last = await inAWithAReadUnderWay();
    signInTo('ws-b');
    last.answer();
    await last.reading;
    expect(shown()).toEqual([]);
  });

  it('isn’t sent what still waited for the last one', async () => {
    const last = await inAWithAReadUnderWay();
    const waiting = rename('A1', 'A1 renamed');
    signInTo('ws-b');
    const workspace = b();
    getDocProviderMock.mockReturnValue(workspace.provider);
    last.answer();
    await waiting;
    expect(workspace.names()).toEqual(['B1', 'B2']);
    expect(last.names()).toEqual(['A1', 'A2']);
    await ensureStyleProfilesHydrated();
    expect(shown()).toEqual(['B1', 'B2']);
  });

  it('is never written what was read from the last one', async () => {
    const { provider } = a();
    getDocProviderMock.mockReturnValue(provider);
    await ensureStyleProfilesHydrated();
    // The sign-in changes hands between a change's read and its write.
    provider.getStyleProfiles.mockImplementationOnce(async () => {
      signInTo('ws-b');
      return { profiles: [def('A1'), def('A2')], version: 1 };
    });
    await rename('A1', 'A1 renamed');
    expect(provider.setStyleProfiles).not.toHaveBeenCalled();
  });
});
