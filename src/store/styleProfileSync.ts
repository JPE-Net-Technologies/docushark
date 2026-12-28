/**
 * styleProfileSync — the seam between the client `styleProfileStore`
 * (canonical, network-free) and the relay's per-workspace style-profile
 * registry (JP-301).
 *
 * Close sibling of `collectionSync.ts`, and deliberately so: the two solve the
 * same problem (a client-authoritative set that must survive two clients
 * writing at once) and share its shape — a serialized read-modify-write against
 * the relay's current set, rebased once on a version conflict. Keeping them
 * parallel rather than extracting a shared helper is a considered call: the
 * collection path is durability-critical and already proven, and refactoring it
 * underneath a new feature would trade a known-good implementation for a
 * speculative one. Extract when a third registry appears.
 *
 * Two things differ from collections, and both come from profiles being
 * **metered storage** rather than free metadata:
 *
 *  - **A push can be legitimately refused** (507, over quota). That is not a
 *    transient miss to swallow — the user's styles did not save and they need
 *    to know, so it surfaces as a notification.
 *  - **Sync is manual, not automatic** (the JP-301 constraint: no sync surface).
 *    Profiles push when the user changes a workspace-scoped one and pull on
 *    sign-in or an explicit Refresh. There is no background reconciler.
 */

import { RelayError, VersionConflictError, type RelayStyleProfileDef } from '../api/relayClient';
import { activeWorkspaceId } from './activeWorkspace';
import {
  useStyleProfileStore,
  type StyleProfile,
} from './styleProfileStore';
import { useNotificationStore } from './notificationStore';
import { getDocProvider, isCloudSignedIn } from './relayDocumentStore';
import { mayAddToWorkspace } from './workspaceRole';

/** What was done here to one of the workspace's profiles. */
interface Change {
  /** The profile to save, or `null` for one to take out. */
  def: RelayStyleProfileDef | null;
  /** It had its turn and didn't arrive. */
  late: boolean;
}

/** What this device knows of one workspace's registry. */
interface Known {
  workspaceId: string | null;
  /** Whether this session has already pulled the workspace's registry. Profiles
   *  hydrate **once** per workspace connection, not on every document-list
   *  refresh: the registry is the user's own working set, and re-pulling it
   *  underneath them mid-session is how a local edit gets silently reverted.
   *  Everything after the first pull is an explicit Refresh. */
  hydrated: boolean;
  /** Changes the registry doesn't have yet, by profile id. One that didn't
   *  arrive goes with the next. */
  unsent: Map<string, Change>;
}

const nothingOf = (workspaceId: string | null): Known => ({ workspaceId, hydrated: false, unsent: new Map() });
let known = nothingOf(null);

/** What's known of the workspace this device is in now. After a switch, or a
 *  sign-in by another tab, that's nothing, and the last one's profiles go. */
function here(): Known {
  const workspaceId = activeWorkspaceId();
  if (known.workspaceId !== workspaceId) {
    if (known.workspaceId !== null) useStyleProfileStore.getState().dropWorkspaceProfiles();
    known = nothingOf(workspaceId);
  }
  return known;
}

/** Forget the connected workspace's sync state. Called when leaving a workspace
 *  so the next sign-in hydrates fresh, to the same one too. */
export function resetStyleProfileSync(): void {
  known = nothingOf(null);
}

/** Pull the registry once per workspace connection. Safe to call on every
 *  document-list fetch — it no-ops after the first success. */
export async function ensureStyleProfilesHydrated(): Promise<void> {
  if (!isCloudSignedIn()) return;
  const mine = here();
  if (mine.hydrated) return;
  mine.hydrated = true;
  try {
    await pullStyleProfiles();
  } catch (e) {
    mine.hydrated = false; // let the next list fetch retry
    console.warn('[styleProfileSync] initial hydrate failed:', e);
  }
}

/** Serialize registry read-modify-writes so concurrent mutations can't
 *  interleave their GET/PUT and clobber each other. */
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

/** Client profile → wire shape. Drops `scope`, which is a client-side concept:
 *  everything in the registry is by definition workspace-scoped. */
export function toRelayDef(profile: StyleProfile): RelayStyleProfileDef {
  return {
    id: profile.id,
    name: profile.name,
    properties: profile.properties,
    createdAt: profile.createdAt,
    ...(profile.favorite ? { favorite: true } : {}),
    ...(profile.collectionIds && profile.collectionIds.length > 0
      ? { collectionIds: profile.collectionIds }
      : {}),
  };
}

/** Wire shape → client profile, stamped back to `workspace` scope. */
export function fromRelayDef(def: RelayStyleProfileDef): StyleProfile {
  return {
    id: def.id,
    name: def.name,
    properties: def.properties,
    createdAt: def.createdAt,
    favorite: def.favorite === true,
    scope: 'workspace',
    ...(def.collectionIds && def.collectionIds.length > 0
      ? { collectionIds: def.collectionIds }
      : {}),
  };
}

/** A registry with these changes made to it. Whatever they don't name stays as
 *  it is, in its place: it may be somebody else's, saved since this device last
 *  read the registry. */
function withChanges(
  defs: RelayStyleProfileDef[],
  changes: ReadonlyMap<string, Change>,
): RelayStyleProfileDef[] {
  const next: RelayStyleProfileDef[] = [];
  for (const def of defs) {
    const change = changes.get(def.id);
    if (!change) next.push(def);
    else if (change.def) next.push(change.def);
  }
  const present = new Set(defs.map((d) => d.id));
  for (const [id, { def }] of changes) if (def && !present.has(id)) next.push(def);
  return next;
}

/** One GET → change → conditional PUT cycle. Sends the fetched registry version
 *  as `expectedVersion`; the changes that arrived are no longer unsent. */
async function pushOnce(
  getStyleProfiles: () => Promise<{ profiles: RelayStyleProfileDef[]; version?: number }>,
  setStyleProfiles: (defs: RelayStyleProfileDef[], expectedVersion?: number) => Promise<void>,
  mine: Known,
): Promise<void> {
  const { profiles: current, version } = await getStyleProfiles();
  // In another workspace by now: what's made for one is never written to the other.
  if (mine !== here()) return;
  const sent = new Map(mine.unsent);
  await setStyleProfiles(withChanges(current, sent), version);
  for (const [id, change] of sent) if (mine.unsent.get(id) === change) mine.unsent.delete(id);
}

/**
 * Read the workspace's registry, make this change to it, write it back.
 * Serialized + auth-gated. A version conflict (another client wrote between our
 * GET and PUT) is rebased exactly once; a second conflict leaves the change
 * unsent.
 *
 * A quota refusal is re-raised to the caller rather than swallowed — see the
 * module note.
 */
function mutateRegistry(mine: Known, id: string, def: RelayStyleProfileDef | null): Promise<void> {
  // Before it's kept as unsent: one that isn't theirs to make never goes along with a later one.
  if (!mayAddToWorkspace()) return Promise.resolve();
  const change: Change = { def, late: false };
  mine.unsent.set(id, change);
  return serialize(async () => {
    change.late = true;
    if (mine.unsent.size === 0) return; // it went with an earlier one
    const provider = getDocProvider();
    const getStyleProfiles = provider?.getStyleProfiles?.bind(provider);
    const setStyleProfiles = provider?.setStyleProfiles?.bind(provider);
    if (!getStyleProfiles || !setStyleProfiles) return;
    if (!isCloudSignedIn() || !mayAddToWorkspace()) return;
    try {
      await pushOnce(getStyleProfiles, setStyleProfiles, mine);
    } catch (e) {
      if (e instanceof VersionConflictError) {
        try {
          await pushOnce(getStyleProfiles, setStyleProfiles, mine);
          return;
        } catch (retryError) {
          reportPushFailure(retryError);
          return;
        }
      }
      reportPushFailure(e);
    }
  });
}

/**
 * Surface a failed push. A 507 means the workspace is out of storage and the
 * styles genuinely did not save — the user has to be told, or they will believe
 * work is backed up when it isn't. Anything else stays best-effort: it is
 * almost always a dropped connection, and the next change takes this one along.
 */
function reportPushFailure(error: unknown): void {
  if (error instanceof RelayError && error.status === 507) {
    useNotificationStore
      .getState()
      .error(
        "Style profiles didn't sync — your workspace is out of storage. " +
          'Free up space, then try again.',
      );
    return;
  }
  console.warn('[styleProfileSync] push failed (best-effort):', error);
}

/**
 * Save one of the workspace's profiles as it is here now: it takes the place of
 * the registry's, or joins it. A local profile never leaves the device.
 */
export function pushStyleProfile(id: string): Promise<void> {
  // First, since a profile of another workspace goes instead of being sent.
  const mine = here();
  const profile = useStyleProfileStore.getState().getProfile(id);
  if (profile?.scope !== 'workspace') return Promise.resolve();
  return mutateRegistry(mine, id, toRelayDef(profile));
}

/**
 * Take one profile out of the workspace, for everybody: deleted here, or no
 * longer synced. Always said outright, never worked out from its not being on
 * this device.
 */
export function removeStyleProfile(id: string): Promise<void> {
  return mutateRegistry(here(), id, null);
}

/**
 * Pull the workspace's registry and hydrate it into the store, replacing the
 * workspace-scoped slice and leaving local profiles untouched. What the
 * registry says stands, also where an earlier change didn't arrive, with two
 * exceptions: a profile it never got, and whatever was changed while it was
 * being read.
 *
 * Returns the number of workspace profiles now present, so a caller driving an
 * explicit Refresh can report what happened.
 */
export function pullStyleProfiles(): Promise<number> {
  return serialize(async () => {
    const provider = getDocProvider();
    const getStyleProfiles = provider?.getStyleProfiles?.bind(provider);
    if (!getStyleProfiles) return 0;
    if (!isCloudSignedIn()) return 0;

    const mine = here();
    let remote: RelayStyleProfileDef[];
    try {
      ({ profiles: remote } = await getStyleProfiles());
    } catch (e) {
      console.warn('[styleProfileSync] pull failed (best-effort):', e);
      return 0;
    }
    if (mine !== here()) return 0; // the registry of a workspace that was left

    const remoteIds = new Set(remote.map((d) => d.id));
    for (const [id, { def, late }] of mine.unsent) {
      if (late && (def === null || remoteIds.has(id))) mine.unsent.delete(id);
    }
    const hydrated = withChanges(remote, mine.unsent).map(fromRelayDef);
    useStyleProfileStore.getState().hydrateWorkspaceProfiles(hydrated);
    return hydrated.length;
  });
}
