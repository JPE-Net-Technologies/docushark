import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
const step = (name: string, result?: unknown) => vi.fn((...args: unknown[]) => {
  calls.push([name, ...args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))].join(' '));
  return result;
});
const mocks = vi.hoisted(() => ({ status: 'restored' as 'restored' | 'none' | 'expired' }));
vi.mock('./restoreCloudSession', () => ({
  restoreCloudSession: async (options: object) => (step('restore')(options), { status: mocks.status }),
  notifyCloudSessionExpired: () => step('say expired')(),
}));
vi.mock('./resumeInterruptedSignIn', () => ({ ensureSignInResumed: async () => step('resume')() }));
vi.mock('./relayConnection', () => ({ loadConnection: async () => ({ workspaceName: 'Boat House' }) }));
vi.mock('./signedInNotice', () => ({
  noticeSignedIn: (...args: unknown[]) => step('say signed in')(...args),
  noticeNotSignedIn: () => step('say not signed in')(),
  noticeStillSignedIn: (name: string) => step('say still signed in')(name),
}));
vi.mock('./authCallback', () => ({ importFromWebsite: async (intent: object) => step('import')(intent) }));

import { STORAGE_KEYS } from '../types/Document';
import { startSession } from './startSession';

const open = step('open');
const start = async (arrival: Parameters<typeof startSession>[0]) => {
  await startSession(arrival, open);
  return calls;
};

beforeEach(() => {
  calls.length = 0;
  mocks.status = 'restored';
  localStorage.clear();
});

describe('starting', () => {
  it('goes on with the saved session, before the editor opens a document', async () => {
    expect(await start(null)).toEqual(['restore {"proactiveList":true}', 'open']);
  });

  it('leaves the list to the session of the workspace document that was open last', async () => {
    localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, 'w1');
    const { usePersistenceStore } = await import('../store/persistenceStore');
    usePersistenceStore.setState({ documents: { w1: { id: 'w1', isRelayDocument: true } as never } });
    expect((await start(null))[0]).toBe('restore {"proactiveList":false}');
    usePersistenceStore.setState({ documents: {} });
  });

  it('says that the saved session has expired, and takes up a sign-in that was interrupted', async () => {
    mocks.status = 'expired';
    expect(await start(null)).toEqual(['restore {"proactiveList":true}', 'say expired', 'resume', 'open']);
  });
});

describe('starting from the website', () => {
  it('signed in: opens at once, without the saved session, then says where this is and offers its documents', async () => {
    void startSession({ signedIn: true, workspaceName: 'Harbour Survey', importIntent: null }, open);
    expect(calls).toEqual(['open', 'say signed in Harbour Survey {"toDocuments":true}']);
  });

  it('with a page to bring in: that opens its own document, once the editor is up', async () => {
    const importIntent = { provider: 'notion', externalId: 'abc' };
    expect(await start({ signedIn: true, workspaceName: null, importIntent })).toEqual([
      'open', 'say signed in null {"toDocuments":false}', `import ${JSON.stringify(importIntent)}`,
    ]);
  });

  it('not signed in there, but here: goes on with the saved session, and says which that is', async () => {
    expect(await start({ signedIn: false })).toEqual(['restore {"proactiveList":true}', 'open', 'say still signed in Boat House']);
  });

  it.each(['none', 'expired'] as const)('not signed in anywhere: says so once (saved session: %s)', async (status) => {
    mocks.status = status;
    expect(await start({ signedIn: false })).toEqual(['restore {"proactiveList":true}', 'resume', 'open', 'say not signed in']);
  });
});
