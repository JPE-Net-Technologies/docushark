/**
 * Persistence helper for the user's relay connection details.
 *
 * Originally Phase 20.3 Slice E.2 Commit 3. As of the Cloud sign-in
 * slice the record also carries the `docushark-web` (Cloud) base URL —
 * which pre-fills the sign-in form — and the relay token's expiry.
 *
 * Decision (JP-324, supersedes the original): the cached JWT is now silently
 * re-asserted on boot when it's still unexpired, so reopening a relay doc on
 * startup is authenticated/online without forcing a manual "Connect" every
 * launch. The restore happens at the session chokepoint
 * (`ensureCollabSessionForDoc` → `chooseRelaySessionToken`), which already loads
 * this record; an expired/absent token still starts engine-only. A 401 on a
 * genuinely-rejected token drops it and forces a fresh sign-in (or, once a token
 * refresher is registered, a silent re-exchange — see `tokenRefresh.ts`).
 *
 * JP-100: the relay token now lives in IndexedDB via `platform.secureStore`
 * (was `localStorage`). These accessors are therefore async. A one-time
 * migration moves any legacy `localStorage` record into the new store on
 * first read so already-signed-in users aren't stranded.
 */

import { secureStore } from '../platform/secureStore';
import { workspaceIdFromRelayToken } from './relayTokenUser';

const STORAGE_KEY = 'docushark-relay-connection';

/**
 * Default Cloud (docushark-web) origin used when none is persisted — e.g. a
 * first-time user arriving via the web one-click handoff, who has no saved
 * connection record yet. Build-time configurable via `VITE_CLOUD_BASE_URL` so a
 * hosted build can pair with its environment's control plane; falls back to the
 * local dev origin. The value is just an origin (not a secret), so the repo
 * default stays generic.
 */
export const DEFAULT_CLOUD_BASE_URL =
  import.meta.env.VITE_CLOUD_BASE_URL ?? 'http://localhost:3000';

/**
 * Display origin for a workspace's symbolic URL (JP-343), e.g.
 * `space.docushark.app/<slug>`. Editor-local — the web's `workspaceUrl` helper
 * isn't importable across repos, and there's no resolve route yet, so this is
 * presentational only. Shared by the Cloud connect modal and the document
 * browser so they format the workspace URL identically.
 */
export const WORKSPACE_URL_BASE = 'space.docushark.app';

export interface RelayConnection {
  /** Origin of the relay (e.g. `http://localhost:9876`). */
  relayUrl: string;
  /** Origin of docushark-web for Cloud sign-in (e.g. `http://localhost:3000`). */
  cloudBaseUrl: string | null;
  /** Last relay app token received from a successful sign-in, or null. */
  jwt: string | null;
  /** Absolute expiry of `jwt` in Unix ms, or null if unknown. */
  jwtExpiresAt: number | null;
  /** Cloud workspace display name, from the sign-in response (JP-343). null if unknown. */
  workspaceName: string | null;
  /** Cloud workspace slug (space.docushark.app/<slug>), from the sign-in response. null if unknown. */
  workspaceSlug: string | null;
  /** The workspace that `jwt` is for, or the last one was, which the name and slug are of. null if unknown. */
  workspaceId: string | null;
}

/** What a workspace is called, and its address, as far as they're known. */
export interface WorkspaceName {
  name: string | null;
  slug: string | null;
}

/**
 * What the workspaces are called that this tab has been in. The record says it
 * only of the last one signed in to, which can be another tab's.
 */
const names = new Map<string | null, WorkspaceName>();

export const workspaceNamed = (workspaceId: string | null): WorkspaceName | undefined => names.get(workspaceId);

function learnName({ workspaceId, workspaceName: name, workspaceSlug: slug }: RelayConnection): void {
  if (name !== null || slug !== null) names.set(workspaceId, { name, slug });
}

/**
 * Whether a record says itself which workspace its name is of. One that an
 * earlier version wrote doesn't: it can have the name of the workspace before.
 */
const saysWhose = (raw: string | null): boolean => typeof (JSON.parse(raw ?? '{}') as Partial<RelayConnection>).workspaceId === 'string';

/** Extra fields that may be merged on save without being clobbered. */
export interface RelayConnectionExtra {
  cloudBaseUrl?: string | null;
  jwtExpiresAt?: number | null;
  workspaceName?: string | null;
  workspaceSlug?: string | null;
}

function parseRecord(raw: string | null): RelayConnection | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RelayConnection>;
    if (typeof parsed.relayUrl !== 'string') return null;
    const jwt = typeof parsed.jwt === 'string' ? parsed.jwt : null;
    return {
      relayUrl: parsed.relayUrl,
      cloudBaseUrl: typeof parsed.cloudBaseUrl === 'string' ? parsed.cloudBaseUrl : null,
      jwt,
      jwtExpiresAt: typeof parsed.jwtExpiresAt === 'number' ? parsed.jwtExpiresAt : null,
      workspaceName: typeof parsed.workspaceName === 'string' ? parsed.workspaceName : null,
      workspaceSlug: typeof parsed.workspaceSlug === 'string' ? parsed.workspaceSlug : null,
      // It came later: an earlier version's record goes by its token.
      workspaceId: typeof parsed.workspaceId === 'string' ? parsed.workspaceId : workspaceIdFromRelayToken(jwt),
    };
  } catch {
    return null;
  }
}

/**
 * One-time migration of the legacy `localStorage` record into the async
 * (IndexedDB-backed) `secureStore`. Runs at most once per process. Writes the
 * record into the new store and only then removes the localStorage copy, so a
 * failed write never strands a signed-in user.
 */
let migrationDone = false;
async function migrateLegacyRecord(): Promise<void> {
  if (migrationDone) return;
  migrationDone = true;
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(STORAGE_KEY);
  } catch {
    return; // storage blocked — nothing to migrate
  }
  if (!legacy) return;
  // Only migrate if the new store doesn't already have it (avoid clobbering a
  // fresher value written via the new path).
  const existing = await secureStore.getItem(STORAGE_KEY);
  if (existing === null) {
    await secureStore.setItem(STORAGE_KEY, legacy);
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore — the new store already has the value */
  }
}

/** Read the persisted connection, or null if none / malformed. */
export async function loadConnection(): Promise<RelayConnection | null> {
  await migrateLegacyRecord();
  const raw = await secureStore.getItem(STORAGE_KEY);
  const connection = parseRecord(raw);
  if (connection && (saysWhose(raw) || !names.has(connection.workspaceId))) learnName(connection);
  return connection;
}

/**
 * Persist URL + JWT. Pass `jwt: null` to record a logged-out URL. Fields
 * in `extra` (cloudBaseUrl, jwtExpiresAt) override the persisted values
 * when provided, and are otherwise preserved from the existing record —
 * so frequent token-only saves don't wipe the Cloud URL. The name goes with
 * the workspace: another tab may have signed in to another one since.
 */
export async function saveConnection(
  relayUrl: string,
  jwt: string | null,
  extra: RelayConnectionExtra = {},
): Promise<void> {
  try {
    const existing = await loadConnection();
    const workspaceId = jwt ? workspaceIdFromRelayToken(jwt) : (existing?.workspaceId ?? null);
    // What it says has been learned with it.
    const named = workspaceNamed(workspaceId);
    const payload: RelayConnection = {
      relayUrl,
      jwt,
      cloudBaseUrl:
        extra.cloudBaseUrl !== undefined ? extra.cloudBaseUrl : existing?.cloudBaseUrl ?? null,
      jwtExpiresAt:
        extra.jwtExpiresAt !== undefined
          ? extra.jwtExpiresAt
          : jwt === null
            ? null
            : existing?.jwtExpiresAt ?? null,
      workspaceName:
        extra.workspaceName !== undefined ? extra.workspaceName : named?.name ?? null,
      workspaceSlug:
        extra.workspaceSlug !== undefined ? extra.workspaceSlug : named?.slug ?? null,
      workspaceId,
    };
    learnName(payload);
    await secureStore.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch (err) {
    console.warn('[relayConnection] Failed to persist:', err);
  }
}

/** Clear the cached JWT but keep the URLs so the form stays pre-filled. */
export async function clearJwt(): Promise<void> {
  const current = await loadConnection();
  if (!current) return;
  await saveConnection(current.relayUrl, null, {
    cloudBaseUrl: current.cloudBaseUrl,
    jwtExpiresAt: null,
    // Signed out → the workspace identity no longer applies.
    workspaceName: null,
    workspaceSlug: null,
  });
}

/** Wipe the entry entirely. */
export async function clearConnection(): Promise<void> {
  await secureStore.removeItem(STORAGE_KEY);
}

/** Test-only: re-arm the one-time legacy migration. */
export function __resetMigrationForTests(): void {
  migrationDone = false;
}
