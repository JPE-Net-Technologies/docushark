/**
 * Boot auto-sign-in (Lean) — actually USE the saved relay token on app restart.
 *
 * On boot the persisted relay token (a short-lived JWT) is loaded but otherwise idle.
 * Reopening a *cloud doc* already auto-signs-in (JP-324 `chooseRelaySessionToken`
 * restores the persisted token into the WS session). This covers the other boot
 * surfaces — a local doc or the Documents home — by:
 *   1. asserting the saved token into the in-memory connection store, and
 *   2. (when asked) standing up a REST-only document provider to load the LIVE
 *      cloud doc list so Documents→Cloud is fresh on startup.
 *
 * Deliberately REST-only: NO WebSocket session, NO Y.Doc engine, NO view binding.
 * That sidesteps the JP-340/341 corruption class (the collab view-bind has no
 * doc-id guard) and the auth-timing race a placeholder WS session would hit. The
 * full live-sync session still comes up the moment the user opens a cloud doc.
 *
 * Multi-workspace (future, light): this operates on the singleton connection
 * record from `loadConnection()`. An enterprise multi-workspace variant would map
 * a `restoreCloudSessions()` over N persisted records — a mechanical lift; not
 * built here.
 */

import { loadConnection } from './relayConnection';
import { attemptTokenRefreshOutcome, sessionEpochNow } from './tokenRefresh';
import { RelayClient } from './relayClient';
import { RestDocumentProvider } from './restDocumentProvider';
import { workspaceIdFromRelayToken } from './relayTokenUser';
import { takeOnUserOf } from './sessionUser';
import { relayFetch } from '../platform/relayFetch';
import { activeWorkspaceId, rememberWorkspaceId } from '../store/activeWorkspace';
import {
  startTokenExpirationMonitor,
  stopTokenExpirationMonitor,
  useConnectionStore,
} from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useNotificationStore } from '../store/notificationStore';

export type RestoreCloudSessionStatus = 'none' | 'expired' | 'restored';

export interface RestoreCloudSessionOptions {
  /**
   * When true, proactively stand up a REST-only provider and load the live cloud
   * doc list. Pass `false` for a relay-doc boot — JP-324 Slice 1's `startSession`
   * loads the list itself (its `onAuthenticated → fetchDocumentList`), so a REST
   * provider here would just churn — and `true` for a local/no-doc boot.
   */
  proactiveList: boolean;
  /** Injectable clock for expiry checks (tests). Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Friendly "your Cloud session expired — sign in again" notice. Reused for a
 * boot-time expiry and a REST 401. Opens the relay quick-connect surface (the
 * JP-237 `docushark:open-cloud-connect` event) rather than auto-launching the
 * device-code flow — the user chooses to re-pair.
 */
export function notifyCloudSessionExpired(): void {
  useNotificationStore.getState().info(
    'Your Cloud session expired. Sign in again to reconnect your workspace.',
    {
      category: 'permanent',
      actionLabel: 'Sign in',
      onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-cloud-connect')),
    },
  );
}

export async function restoreCloudSession(
  opts: RestoreCloudSessionOptions,
): Promise<{ status: RestoreCloudSessionStatus }> {
  const now = opts.now ?? Date.now;

  const conn = await loadConnection();
  if (!conn?.relayUrl || !conn.jwt) return { status: 'none' };

  // Expiry semantics match `connectionStore.isTokenValid`: a null expiry is
  // treated as "no known expiry → assume valid".
  if (conn.jwtExpiresAt !== null && now() >= conn.jwtExpiresAt) {
    // JP-390: the token is expired, so we never authenticate — but it still
    // carries the workspace this session belonged to. Recover that scope from
    // the (unverified) payload so the cached relay docs stay correctly scoped
    // and listed offline. Covers a first boot after upgrade where no prior
    // in-app `setToken` recorded the workspace. Decoding never verifies `exp`.
    rememberWorkspaceId(workspaceIdFromRelayToken(conn.jwt));
    return { status: 'expired' };
  }

  // The literal "the app actually uses the saved token on restart": put it into
  // the in-memory connection store so it's live immediately (and so
  // `chooseRelaySessionToken` prefers it for any subsequent relay-doc reopen).
  useConnectionStore.getState().setToken(conn.jwt, conn.jwtExpiresAt);

  // Always stand up the REST provider when the cached token is valid, so the
  // editor counts as signed in (`isCloudSignedIn()` = authenticated + provider)
  // — without this, a cached-REST boot left `authenticated` false and
  // `docProvider` null, so transferring a local doc to the workspace silently
  // no-op'd (the gate `isAuthenticated()` was false). `proactiveList` now only
  // gates the *eager list fetch*: a relay-doc boot skips it (the WS handshake
  // loads the list), a local/no-doc boot does it here.
  standUpRestProvider(conn.relayUrl, conn.jwt, { fetchList: opts.proactiveList });

  return { status: 'restored' };
}

/**
 * Stand up a REST-only document provider for a relay + token and load the live
 * cloud doc list — **no WebSocket session, no Y.Doc engine, no view binding**.
 * This is the "signed in, no doc open" state shared by boot auto-sign-in
 * (`restoreCloudSession`) and an explicit Cloud sign-in (`completeCloudSignIn`).
 * Deliberately avoids a placeholder WS session, which would emit a JOIN_DOC for
 * a doc the relay has no record of (→ ERR_UNKNOWN_DOC) and risk the
 * doc-id-guardless collab view-bind (JP-340/341). The full live-sync session
 * comes up when the user opens a cloud doc (`ensureCollabSessionForDoc`).
 *
 * Sets `authenticated` true (so `isCloudSignedIn()` is true and the transfer
 * gate passes) and, when `fetchList` is set, fires `fetchDocumentList` (+
 * stale-cache refresh, JP-324) so the live list loads. Either way it reflects
 * "the relay accepted our token" (REST-verified). The WS `connectionStore.status`
 * stays disconnected until a cloud doc is opened.
 *
 * `fetchList` defaults to `true` (an explicit Cloud sign-in wants the list now);
 * a relay-doc boot passes `false` so the WS handshake's own `onAuthenticated`
 * fetch isn't doubled.
 */
export function standUpRestProvider(
  relayUrl: string,
  token: string,
  opts: { fetchList?: boolean } = {},
): void {
  const relayStore = useRelayDocumentStore.getState();
  // First, because what somebody may do with a document goes by who they are. The live WS
  // path sets the user from MESSAGE_AUTH_RESPONSE, but a REST-only session never gets one.
  const changed = takeOnUserOf(token);
  // What another person could do with these documents doesn't hold for this one.
  if (changed === 'person') relayStore.clearRelayDocuments();
  // With another role, the list says again what may be done with each document.
  const fetchList = (opts.fetchList ?? true) || changed !== null;
  const session = sessionEpochNow();
  const isOver = () => sessionEpochNow() !== session;
  let latest = token;
  const client = new RelayClient({
    baseUrl: relayUrl,
    // The one this tab has by the time of a request. What the editor shows and
    // saves goes by that one's workspace, so a request must too: a renewed token
    // can be for another, once somebody isn't in the first of theirs any more.
    // Not after a sign-in or a switch, though. What's under way then, such as
    // files on their way, ends where it began.
    token: () => {
      if (!isOver()) latest = useConnectionStore.getState().token ?? latest;
      return latest;
    },
    fetchImpl: relayFetch,
    onUnauthorized: () => {
      // It says nothing of the session there is by now.
      if (isOver()) return;
      // JP-420: try a silent token refresh before giving up (no-op until a
      // refresher is registered). On success the provider is rebuilt with the
      // fresh token; only on failure is it dropped, with a prompt to sign in.
      void renewRestSession(relayUrl).then((renewed) => {
        if (renewed) return;
        refusedToken = latest;
        endRestSession();
      });
    },
  });
  relayStore.setProvider(new RestDocumentProvider(client));

  const conn = useConnectionStore.getState();

  // Record the relay identity (host) BEFORE the list fetch. Only `startSession`
  // (a WS session) otherwise calls `setHost`, so in a REST-only session
  // `connection.host` is null and `fetchDocumentList` registers every doc with
  // `relayId: 'unknown'` (relayDocumentStore). That 'unknown' then never matches
  // the connected relay address once a WS session goes live, leaving the doc's
  // sync badge stuck on 'idle' even while fully synced. Setting it here = the
  // same address `startSession` would set (`new URL(serverUrl).host`), so the WS
  // session later overwrites it with an identical address (+ the ws:// url).
  try {
    conn.setHost({ address: new URL(relayUrl).host, url: relayUrl });
  } catch {
    /* malformed relayUrl — leave host unset (registration falls back to 'unknown') */
  }

  relayStore.setAuthenticated(true, { skipFetch: !fetchList });

  // Keep the token renewing while no socket session does. That session's
  // monitor acts only while its socket is authenticated, so with a local
  // document open the hour-long token lapsed, and a lapsed token can't be
  // renewed: the editor went on as if signed out of the workspace (DSK-289).
  // A live socket session keeps its own monitor.
  if (useConnectionStore.getState().status !== 'authenticated') startRestSessionTokenMonitor(relayUrl);
}

/**
 * Renewal for a REST-only session (DSK-289): renew the token before it lapses,
 * and end the session, with the sign-in prompt, if it lapses unrenewed.
 */
function startRestSessionTokenMonitor(relayUrl: string): void {
  startTokenExpirationMonitor({
    isActive: () => useRelayDocumentStore.getState().authenticated,
    onTokenExpiring: () => {
      void renewRestSession(relayUrl);
    },
    onTokenExpired: () => {
      void renewRestSession(relayUrl).then((renewed) => {
        if (!renewed) endRestSession();
      });
    },
  });
}

/**
 * Renew the relay token of a session without a socket. For somebody who isn't in
 * the first of their workspaces any more, it's the next one's: that has a list of
 * its own.
 */
export async function renewRestSession(relayUrl: string): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  const outcome = await attemptTokenRefreshOutcome();
  if (outcome === 'failed') return false;
  // Signed out, in again or over to another workspace while it ran: that dealt
  // with the session itself (a sign-in or switch stood up its own, perhaps on
  // another relay), so this one is left alone.
  if (outcome === 'superseded') return true;
  const fresh = useConnectionStore.getState().token;
  if (!fresh) return false;
  standUpRestProvider(relayUrl, fresh, { fetchList: activeWorkspaceId() !== workspaceId });
  return true;
}

/** The last token the workspace refused and that couldn't be renewed. */
let refusedToken: string | null = null;

/** Whether signing in with a saved token again would only be refused again. */
export function wasRefused(token: string): boolean {
  return token === refusedToken;
}

/** The REST-only session can't go on: drop it and prompt a re-sign-in. */
function endRestSession(): void {
  stopTokenExpirationMonitor();
  const s = useRelayDocumentStore.getState();
  s.setProvider(null);
  s.setAuthenticated(false);
  notifyCloudSessionExpired();
}
