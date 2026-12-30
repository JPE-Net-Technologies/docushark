/**
 * What this device knows of the style profiles of the workspace it's in, besides
 * what's on the screen: whether they've been read, and which changes are still on
 * their way there. The sibling of `workspaceCollections.ts`.
 *
 * This lasts for as long as the app runs. It doesn't import the workspace's
 * documents, so that the end of a session can forget it there and then.
 */

import type { RelayStyleProfileDef } from '../api/relayClient';
import { activeWorkspaceId } from './activeWorkspace';
import { useStyleProfileStore } from './styleProfileStore';

/** What was done here to one of the workspace's profiles. */
export interface ProfileChange {
  /** The profile to save, or `null` for one to take out. */
  def: RelayStyleProfileDef | null;
  /** It had its turn and didn't arrive. */
  late: boolean;
}

/** One workspace's registry, as this device knows it. */
export interface KnownProfiles {
  readonly workspaceId: string | null;
  /** Whether this session has already pulled the workspace's registry. Profiles
   *  hydrate **once** per workspace connection, not on every document-list
   *  refresh: the registry is the user's own working set, and re-pulling it
   *  underneath them mid-session is how a local edit gets silently reverted.
   *  Everything after the first pull is an explicit Refresh. */
  hydrated: boolean;
  /** Changes the registry doesn't have yet, by profile id. One that didn't
   *  arrive goes with the next. */
  readonly unsent: Map<string, ProfileChange>;
}

const nothingOf = (workspaceId: string | null): KnownProfiles => ({ workspaceId, hydrated: false, unsent: new Map() });
let known = nothingOf(null);

/** What's known of the workspace this device is in now. After a switch, or a
 *  sign-in by another tab, that's nothing, and the last one's profiles go. */
export function knownProfilesHere(): KnownProfiles {
  const workspaceId = activeWorkspaceId();
  if (known.workspaceId !== workspaceId) {
    if (known.workspaceId !== null) useStyleProfileStore.getState().dropWorkspaceProfiles();
    known = nothingOf(workspaceId);
  }
  return known;
}

/** Leaving a workspace: its profiles go from the screen, and nothing that was
 *  known of them stays, so the next sign-in hydrates fresh, to the same one too.
 *  Local (personal) profiles and the built-ins are kept. */
export function leaveWorkspaceProfiles(): void {
  known = nothingOf(null);
  useStyleProfileStore.getState().dropWorkspaceProfiles();
}
