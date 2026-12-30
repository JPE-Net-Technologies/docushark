/**
 * What each action on one of the workspace's styles does to the workspace's list: its own style's
 * change and no other, whatever this device last read.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';

const relay = vi.hoisted(() => ({ list: [] as Array<{ id: string; name: string; properties: Record<string, unknown> }>, version: 1 }));
vi.mock('../../store/relayDocumentStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/relayDocumentStore')>();
  const provider = {
    getStyleProfiles: async () => ({ profiles: structuredClone(relay.list), version: relay.version }),
    setStyleProfiles: async (list: typeof relay.list) => {
      relay.list = structuredClone(list);
      relay.version += 1;
    },
  };
  return { ...mod, isCloudSignedIn: () => true, getDocProvider: () => provider };
});
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: async () => true }));

import '../../shapes/Rectangle';
import type { RectangleShape } from '../../shapes/Shape';
import { useDocumentStore } from '../../store/documentStore';
import { seedProfiles, useStyleProfileStore, type StyleProfile } from '../../store/styleProfileStore';
import { ensureStyleProfilesHydrated } from '../../store/styleProfileSync';
import { leaveWorkspaceProfiles } from '../../store/workspaceStyleProfiles';
import { StudioModal } from './studio/StudioModal';
import { useProfileActions } from './useProfileActions';

const style = (id: string) => ({ id, name: id, properties: { fill: '#111111', stroke: '#222222', strokeWidth: 2, opacity: 1, cornerRadius: 9 }, createdAt: 1 });
const red: RectangleShape = {
  id: 'r', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ff0000', stroke: '#222222', strokeWidth: 2, cornerRadius: 0,
};
const profile = (id: string): StyleProfile => useStyleProfileStore.getState().getProfile(id)!;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
type Actions = ReturnType<typeof useProfileActions>;

beforeEach(async () => {
  leaveWorkspaceProfiles();
  useDocumentStore.getState().addShape(red);
  useStyleProfileStore.setState({ profiles: seedProfiles([{ ...style('Mine'), favorite: false, scope: 'local' }], []) });
  relay.list = [style('A'), style('B')];
  await ensureStyleProfilesHydrated();
  // Saved by a colleague since: this device doesn't have it.
  relay.list = [style('Colleague’s'), ...relay.list];
});
afterEach(cleanup);

it.each<[string, (actions: Actions) => unknown, string[]]>([
  ['Rename', (actions) => actions.renameProfile('A', 'A2'), ['Colleague’s', 'A2', 'B']],
  ['Update with Current', (actions) => actions.updateProfileFromShape('A'), ['Colleague’s', 'A', 'B']],
  ['Reset to Shape', (actions) => actions.resetProfileFromShape(profile('A')), ['Colleague’s', 'A', 'B']],
  ['Delete', (actions) => actions.deleteProfileById(profile('A')), ['Colleague’s', 'B']],
  ['Stop syncing', (actions) => actions.setProfileScope(profile('A'), 'local'), ['Colleague’s', 'B']],
  ['Sync to workspace', (actions) => actions.setProfileScope(profile('Mine'), 'workspace'), ['Colleague’s', 'A', 'B', 'Mine']],
  ['Rename one of your own', (actions) => actions.renameProfile('Mine', 'Mine2'), ['Colleague’s', 'A', 'B']],
])('%s', async (what, action, list) => {
  const { result } = renderHook(() => useProfileActions([red]));
  await act(async () => void (await action(result.current)));
  await settle();
  expect(relay.list.map((d) => d.name)).toEqual(list);
  if (what.startsWith('Update') || what.startsWith('Reset')) {
    expect(relay.list.map((d) => d.properties['fill'])).toEqual(['#111111', '#ff0000', '#111111']);
  }
});

it('forgetting a setting in the Studio', async () => {
  render(<StudioModal profileId="A" onClose={() => {}} />);
  fireEvent.click(screen.getAllByRole('button', { name: /corner radius/i })[0]!);
  await settle();
  expect(relay.list.map((d) => [d.name, 'cornerRadius' in d.properties])).toEqual([['Colleague’s', true], ['A', false], ['B', true]]);
});
