/**
 * Who is on a document, and why. A workspace’s owner can open and change every document in
 * it, so they belong in the list even where nobody shared it with them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PeopleStack } from './PeopleStack';
import { useWorkspaceDirectory } from '../../store/workspaceDirectoryStore';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import type { WorkspaceMember } from '../../api/webClient';

const person = (userId: string, displayName: string, role: string) =>
  ({ userId, displayName, email: `${userId}@x.co`, role }) as WorkspaceMember;
const share = (userId: string, permission = 'edit') => ({ userId, userName: userId, permission, sharedAt: 1 });
const plan = (over: object = {}) =>
  ({ type: 'remote', id: 'plan', name: 'Plan', workspaceId: 'ws', ownerId: 'ben', ownerName: 'ben', sharedWith: [], ...over }) as unknown as DocumentRecord;

const label = () => document.querySelector('.people-stack')?.getAttribute('aria-label');
const avatars = () => [...document.querySelectorAll('.people-stack__avatar')].map((a) => a.textContent);

beforeEach(() =>
  useWorkspaceDirectory
    .getState()
    .setMembers([person('ada', 'Ada', 'owner'), person('ben', 'Ben', 'member'), person('chloe', 'Chloé', 'member')], 'ws'),
);
afterEach(() => {
  cleanup();
  useWorkspaceDirectory.getState().clear();
});

describe('the people on a document', () => {
  it('include the workspace’s owner, with the reason', () => {
    render(<PeopleStack record={plan({ sharedWith: [share('chloe')] })} />);
    expect(label()).toBe('Owner: Ben · Shared with Chloé · Owns the workspace: Ada');
    expect(avatars()).toEqual(['BE', 'CH', 'AD']);
  });

  it('name nobody twice: its owner first, then whoever owns the workspace, then those it’s shared with', () => {
    render(<PeopleStack record={plan({ ownerId: 'ada', ownerName: 'ada' })} />);
    expect(label()).toBe('Owner: Ada');
    cleanup();
    render(<PeopleStack record={plan({ sharedWith: [share('ada', 'view'), share('chloe')] })} />);
    expect(label()).toBe('Owner: Ben · Shared with Chloé · Owns the workspace: Ada');
  });

  it('are not taken from another workspace', () => {
    render(<PeopleStack record={plan({ workspaceId: 'another' })} />);
    expect(label()).toBe('Owner: Ben');
  });

  it('nobody shared with is called its owner', () => {
    render(<PeopleStack record={plan({ ownerId: undefined, ownerName: undefined, sharedWith: [share('chloe')] })} onOpenAccess={vi.fn()} />);
    expect(screen.getByRole('button').getAttribute('aria-label')).toBe(
      'Shared with Chloé · Owns the workspace: Ada · Click to manage access',
    );
  });

  it('are nobody on a document that’s only on this device', () => {
    render(<PeopleStack record={{ type: 'local', id: 'x', name: 'x' } as unknown as DocumentRecord} />);
    expect(label()).toBe('No collaborator information');
  });
});
