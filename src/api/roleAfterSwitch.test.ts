/**
 * Who somebody is, and what they are in the workspace, follows the token when it changes:
 * after a switch to another workspace, or another person's sign-in, without a reload.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./relayConnection', async (original) => ({ ...(await original<typeof import('./relayConnection')>()), loadConnection: vi.fn(async () => null) }));

import { standUpRestProvider } from './restoreCloudSession';
import { useConnectionStore } from '../store/connectionStore';
import { useUserStore } from '../store/userStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';

const RELAY = 'https://relay.example.com';

function token(sub: string, workspace: string, role?: string): string {
  const part = (claims: object) => Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ sub, wsp: [{ id: workspace, ...(role ? { role } : {}) }] })}.signature`;
}

/** As a switch or a sign-in does: the token first, and then the documents' side of the session. */
function takesOn(jwt: string) {
  useConnectionStore.getState().setToken(jwt, null);
  standUpRestProvider(RELAY, jwt, { fetchList: false });
}

const who = () => {
  const user = useUserStore.getState().currentUser;
  return user && { id: user.id, role: user.role, name: user.displayName };
};

describe('the role follows the workspace', () => {
  beforeEach(() => {
    useConnectionStore.setState({ user: null, token: null });
  });

  it('an owner who switches to where they’re a viewer is a viewer there', () => {
    takesOn(token('ada', 'harbour', 'owner'));
    expect(useUserStore.getState().isCurrentUserWorkspaceOwner()).toBe(true);
    takesOn(token('ada', 'tidewater', 'viewer'));
    expect(who()).toMatchObject({ id: 'ada', role: 'viewer' });
    expect(useUserStore.getState().isCurrentUserWorkspaceOwner()).toBe(false);
  });

  it('and is the owner again when they come back', () => {
    takesOn(token('ada', 'tidewater', 'viewer'));
    takesOn(token('ada', 'harbour', 'owner'));
    expect(useUserStore.getState().isCurrentUserWorkspaceOwner()).toBe(true);
  });

  it('another person’s sign-in is that person', () => {
    useConnectionStore.setState({ user: { id: 'ada', username: 'Ada Okafor', role: 'owner' } });
    takesOn(token('ben', 'harbour', 'member'));
    expect(who()).toEqual({ id: 'ben', role: 'member', name: 'ben' });
    takesOn(token('chloe', 'harbour', 'member'));
    expect(who()).toEqual({ id: 'chloe', role: 'member', name: 'chloe' });
  });

  it('a name that’s known stays with its person', () => {
    useConnectionStore.setState({ user: { id: 'ada', username: 'Ada Okafor', role: 'owner' } });
    takesOn(token('ada', 'tidewater', 'member'));
    expect(who()).toEqual({ id: 'ada', role: 'member', name: 'Ada Okafor' });
  });

  it('a token that names no role has none', () => {
    takesOn(token('ada', 'harbour', 'owner'));
    takesOn(token('ada', 'elsewhere'));
    expect(useUserStore.getState().isCurrentUserWorkspaceOwner()).toBe(false);
  });

  it('unless it names no workspace: a relay with only one', () => {
    useConnectionStore.setState({ user: { id: 'ada', username: 'Ada Okafor', role: 'owner' } });
    const part = (claims: object) => Buffer.from(JSON.stringify(claims)).toString('base64url');
    takesOn(`${part({ alg: 'RS256' })}.${part({ sub: 'ada' })}.signature`);
    expect(who()).toEqual({ id: 'ada', role: 'owner', name: 'Ada Okafor' });
  });

  it('the documents’ side hears of the session once the role is right', () => {
    takesOn(token('ada', 'harbour', 'owner'));
    const roles: Array<string | undefined> = [];
    const spy = vi.spyOn(useRelayDocumentStore.getState(), 'setAuthenticated').mockImplementation(() => {
      roles.push(useUserStore.getState().currentUser?.role);
    });
    takesOn(token('ada', 'tidewater', 'viewer'));
    expect(roles).toEqual(['viewer']);
    spy.mockRestore();
  });

  it('another person starts without what the first could do with the documents', () => {
    takesOn(token('ada', 'harbour', 'owner'));
    useRelayDocumentStore.setState({ relayDocuments: { d1: { id: 'd1' } as never } });
    takesOn(token('ben', 'harbour', 'member'));
    expect(useRelayDocumentStore.getState().relayDocuments).toEqual({});
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
  });

  it('the same person keeps the list, and has it read again only when their role is another', () => {
    const told = vi.spyOn(useRelayDocumentStore.getState(), 'setAuthenticated');
    takesOn(token('ada', 'harbour', 'owner'));
    useRelayDocumentStore.setState({ relayDocuments: { d1: { id: 'd1' } as never } });
    takesOn(token('ada', 'harbour', 'owner'));
    expect(told).toHaveBeenLastCalledWith(true, { skipFetch: true });
    takesOn(token('ada', 'harbour', 'viewer'));
    expect(told).toHaveBeenLastCalledWith(true, { skipFetch: false });
    expect(Object.keys(useRelayDocumentStore.getState().relayDocuments)).toEqual(['d1']);
    told.mockRestore();
  });

  it('a renewed token with nothing new in it tells nobody', () => {
    takesOn(token('ada', 'harbour', 'owner'));
    const before = useConnectionStore.getState().user;
    takesOn(token('ada', 'harbour', 'owner'));
    expect(useConnectionStore.getState().user).toBe(before);
  });

  it('one that names nobody changes nothing', () => {
    useConnectionStore.setState({ user: { id: 'ada', username: 'Ada Okafor', role: 'owner' } });
    takesOn('not.a.token');
    expect(who()).toEqual({ id: 'ada', role: 'owner', name: 'Ada Okafor' });
  });
});
