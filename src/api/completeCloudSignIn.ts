/**
 * Shared tail of a successful Cloud sign-in: persist the connection record,
 * commit the relay app token, and establish the **REST-only** signed-in state
 * (token + live cloud doc list).
 *
 * It deliberately does NOT start a WebSocket collab session. Sign-in's job is
 * connect → authenticate → load the doc list — not open a document. A
 * placeholder session would emit a `JOIN_DOC` for a doc the relay has no record
 * of (→ `ERR_UNKNOWN_DOC`, a scary WS error + toasts) and risk the
 * doc-id-guardless collab view-bind (JP-340/341). The live-sync session for a
 * specific doc comes up via `ensureCollabSessionForDoc` — invoked here only for a
 * confirmed relay doc the caller was already viewing.
 *
 * Shared by the device-code flow (`CloudConnectPanel`) and the web `/auth/callback`
 * handoff (`authCallback`) so both drive the same proven path
 * (mirrors `restoreCloudSession`'s REST-only boot sign-in).
 */

import { readOpenDocumentId } from '../collaboration/openDocumentSource';
import { activeWorkspaceId, DEFAULT_WORKSPACE_ID } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { belongsToAnotherWorkspace } from '../store/documentWorkspace';
import { useStyleProfileStore } from '../store/styleProfileStore';
import { leaveWorkspaceCollections } from '../store/workspaceCollections';
import { saveConnection } from './relayConnection';
import { workspaceIdFromRelayToken } from './relayTokenUser';
import { standUpRestProvider } from './restoreCloudSession';
import { beginSessionChange } from './tokenRefresh';

/** Convert a REST origin (http://host:port) to the matching WS URL (ws://host:port/ws). */
export function restUrlToWsUrl(restUrl: string): string {
  return restUrl
    .replace(/\/+$/, '')
    .replace(/^http:\/\//, 'ws://')
    .replace(/^https:\/\//, 'wss://')
    .concat('/ws');
}

export interface CompleteCloudSignInArgs {
  /** Relay REST origin, e.g. `http://localhost:9876`. */
  relayUrl: string;
  /** docushark-web origin — persisted so it pre-fills the sign-in form next time. */
  cloudBaseUrl: string;
  /** Relay app token (RS256 JWT). */
  token: string;
  /** Absolute token expiry (Unix ms), or null if unknown. */
  expiresAt: number | null;
  /**
   * The doc the user is currently viewing, or null for none. The one that's open
   * by the time this is called takes its place. Its live session is opened ONLY
   * when it's a known relay doc (`remote`/`cached`); a local/scratch/unknown id
   * stays REST-only (no WS JOIN). Omit for a plain sign-in, which opens none.
   */
  documentId?: string | null;
  /**
   * Cloud workspace display name + slug from the sign-in response (JP-343), for
   * the relay page. Persisted in the connection record, never in the JWT claim.
   * Omit on the cached-key-reuse path — `saveConnection` preserves the prior values.
   */
  workspaceName?: string | null;
  workspaceSlug?: string | null;
}

export async function completeCloudSignIn(args: CompleteCloudSignInArgs): Promise<void> {
  const { relayUrl, cloudBaseUrl, token, expiresAt, workspaceName, workspaceSlug } = args;
  // Signing in can take minutes. This is about what's open by now, not what was when it began.
  const openByNow = args.documentId === undefined ? undefined : readOpenDocumentId();
  let documentId = openByNow === undefined ? args.documentId : openByNow;

  // Signing in to another workspace closes a document of the last one, as
  // switching does (DSK-320). First, so its last edits are saved as its own.
  if (documentId && belongsToAnotherWorkspace(documentId, token)) {
    const { usePersistenceStore } = await import('../store/persistenceStore');
    const { useNotificationStore } = await import('../store/notificationStore');
    const { currentDocumentId, currentDocumentName, newDocument } = usePersistenceStore.getState();
    if (currentDocumentId === documentId) {
      newDocument();
      useNotificationStore
        .getState()
        .info(`“${currentDocumentName}” belongs to another workspace, so it was closed. Your changes sync when you open it there.`);
    }
    documentId = null;
  }

  // Persist URLs + token (+ workspace display identity), then assert the token
  // into the in-memory connection store so the token-expiry monitor + any later
  // relay-doc reopen read it. Pass workspace name/slug only when present so the
  // cached-reuse path doesn't clobber previously-persisted values.
  // Saved before the token is set: the title bar reads the saved name when the
  // token changes. The change is marked for the whole span, so no renewal of
  // the previous session saves anything over this one (DSK-320).
  const endSessionChange = beginSessionChange();
  try {
    await saveConnection(relayUrl, token, {
      cloudBaseUrl,
      jwtExpiresAt: expiresAt,
      ...(workspaceName !== undefined ? { workspaceName } : {}),
      ...(workspaceSlug !== undefined ? { workspaceSlug } : {}),
    });
    // The last workspace's collections and style profiles go, as on a sign-out. This one's come with its document list.
    if ((workspaceIdFromRelayToken(token) ?? DEFAULT_WORKSPACE_ID) !== activeWorkspaceId()) {
      leaveWorkspaceCollections();
      useStyleProfileStore.getState().dropWorkspaceProfiles();
    }
    useConnectionStore.getState().setToken(token, expiresAt);
  } finally {
    endSessionChange();
  }

  // REST-only signed-in state: token + live cloud doc list. No WS session, no
  // Y.Doc engine, no view binding — so no phantom JOIN_DOC and no view-bind risk.
  standUpRestProvider(relayUrl, token);

  // If the user was already viewing a relay doc, bring its live session up now —
  // correctly gated (local/unknown ids never get a CRDT engine, JP-64). This is
  // the only path that opens a WS session at sign-in, and only for a real relay
  // doc. Lazy import avoids a module cycle (ensureCollabSession imports
  // `restUrlToWsUrl` from here).
  if (documentId) {
    const record = useDocumentRegistry.getState().getRecord(documentId);
    // A live collab engine for this exact doc also makes it a confirmed relay doc:
    // the engine only ever exists for relay docs (local docs never get one, JP-64),
    // and an expired-session boot brings the active doc up engine-only BEFORE its
    // registry record loads (warmupCache stores content, not a record; the REST list
    // re-fetch is async). Without this the active doc stayed offline until a manual
    // doc switch (JP-392). Lazy import mirrors the ensureCollabSession import below.
    const { useCollaborationStore } = await import('../collaboration/collaborationStore');
    const collab = useCollaborationStore.getState();
    const engineLiveForDoc = collab.isActive && collab.config?.documentId === documentId;
    const knownRelayDoc = record !== undefined && (record.type === 'remote' || record.type === 'cached');
    if (engineLiveForDoc || knownRelayDoc) {
      const { ensureCollabSessionForDoc } = await import('../collaboration/ensureCollabSession');
      await ensureCollabSessionForDoc(documentId);
    }
  }
}
