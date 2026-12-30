/**
 * Collaboration Store
 *
 * Manages the collaboration state and ties together:
 * - YjsDocument for CRDT-based shape sync
 * - UnifiedSyncProvider for WebSocket communication
 * - Integration with documentStore for local state
 *
 * This store handles:
 * - Starting/stopping collaboration sessions
 * - Syncing local changes to remote peers
 * - Applying remote changes to local state
 * - Managing presence (cursor positions, selections)
 *
 * Phase 14.1 Collaboration Overhaul - Uses UnifiedSyncProvider
 */

import { create } from 'zustand';
import { IndexeddbPersistence } from 'y-indexeddb';
import type { Doc } from 'yjs';
import { YjsDocument } from './YjsDocument';
import { hasOpenDocumentIdSource, readOpenDocumentId } from './openDocumentSource';
import type { ProsePageMeta, CanvasPageMeta } from './YjsDocument';
import { collabIdbRoom } from './collabRoom';
import { finishMaking } from './finishMaking';
import { UnifiedSyncProvider, AwarenessUserState } from './UnifiedSyncProvider';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { registerCollabOwnsActivePageLoad } from '../store/pageStore';
import {
  reattachAwaitingRelayDocument,
  syncCurrentDocToRelayOnConnect,
  uploadCollabBlobsOnConnect,
} from '../store/persistenceStore';
import { getSyncStateManager } from './SyncStateManager';
import {
  useConnectionStore,
  type ConnectionStatus,
  isRelayAuthenticated,
  startTokenExpirationMonitor,
  stopTokenExpirationMonitor,
  getTokenTimeRemaining,
  relaySessionUsable,
  muteConnectionToasts,
  markReconnectCancelled,
  clearReconnectTerminal,
} from '../store/connectionStore';
import { attemptTokenRefresh } from '../api/tokenRefresh';
import { renewRestSession, standUpRestProvider } from '../api/restoreCloudSession';
import { userFromRelayToken } from '../api/relayTokenUser';
import { localPresence } from './localPresence';
import { useWorkspaceDirectory } from '../store/workspaceDirectoryStore';
import { usePresenceStore } from '../store/presenceStore';
import { RelayClient } from '../api/relayClient';
import { RestDocumentProvider } from '../api/restDocumentProvider';
import { clearJwt, saveConnection } from '../api/relayConnection';
import { useNotificationStore } from '../store/notificationStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { isBeingMade } from '../store/beingMade';
import { clearNotLive, setNotLive } from '../store/notLive';
import { belongsToAnotherWorkspace } from '../store/documentWorkspace';
import { leaveWorkspaceCollections } from '../store/workspaceCollections';
import { leaveWorkspaceProfiles } from '../store/workspaceStyleProfiles';
import { isForeignRelayDoc } from '../types/DocumentRegistry';
import { mutateDocument } from '../store/writeProvenance';
import type { JSONContent } from '@tiptap/core';
import type { Shape } from '../shapes/Shape';
import type { CSLItem, CitationStyle } from '../types/Citation';
import type { Field } from '../types/Field';
import type { SettingValue } from '../types/DocumentSettings';
import type { DocEvent } from './protocol';
import { isDeletedDocError, isUnknownDocError, isViewForbiddenError } from './protocol';
import { throttle } from '../utils/requestUtils';
import { getAdaptiveBudget } from '../platform/adaptiveBudget';
import { relayFetch } from '../platform/relayFetch';

/** Convert a WS server URL to the matching REST origin for the same relay. */
function wsUrlToHttpOrigin(wsUrl: string): string {
  return wsUrl
    .replace(/^ws:\/\//, 'http://')
    .replace(/^wss:\/\//, 'https://')
    .replace(/\/ws\/?$/, '');
}

/**
 * Collaboration session configuration
 */
export interface CollaborationConfig {
  /** WebSocket URL (e.g., ws://localhost:9876/ws) */
  serverUrl: string;
  /** Document ID to collaborate on */
  documentId: string;
  /** The document was made just now, so there's no sync data of it on this device. */
  isNew?: boolean;
  /** Relay app token (RS256 JWT) obtained via Cloud sign-in. */
  token?: string;
  /** Local user info */
  user: {
    id: string;
    name: string;
    color: string;
  };
}

/**
 * Remote user with awareness state
 */
export interface RemoteUser extends AwarenessUserState {
  clientId: number;
}

/**
 * What it means that the relay didn't let a document in, as one it doesn't
 * know. The workspace is asked for that (`refusedDocument.ts`):
 *
 * - `'refused'`: not known yet, or a passing thing;
 * - `'content-lost'`: the workspace lists it, and has nothing else of it;
 * - `'unlisted'`: the workspace has nothing of it at all;
 * - `'back'`: after either of those the workspace has it again, and not from
 *   here. It's joined once what this device has is kept apart.
 */
export type JoinRefusal = 'refused' | 'content-lost' | 'unlisted' | 'back';

/**
 * Collaboration store state
 */
interface CollaborationState {
  /** Whether collaboration is active */
  isActive: boolean;
  /** Current connection status */
  connectionStatus: ConnectionStatus;
  /**
   * Whether the document is synced with server. Session-level: set on the
   * first completed handshake and NOT reset on a transient connection drop
   * (only session teardown clears it) — it answers "has the relay confirmed
   * authoritative state at least once this session?". Consumers that mean
   * "did an exchange complete on the CURRENT connection?" must key off
   * `syncEpoch` instead (JP-423).
   */
  isSynced: boolean;
  /**
   * Count of completed sync handshakes (provider sync step 2) across this
   * store's lifetime (JP-423). Bumps exactly once per connection that reaches
   * a full exchange — the provider's internal synced flag resets on every
   * drop — so effects can depend on it to re-run per completed handshake
   * without proxying through auth-status flickers. Monotonic and deliberately
   * NOT reset on session teardown, so effect deps can never alias across
   * sessions; pair with `sessionEpoch` when session identity matters.
   */
  syncEpoch: number;
  /**
   * Whether the local `y-indexeddb` persistence has finished loading the
   * Y.Doc from IndexedDB (JP-108 step 3). The CRDT→view adopt must wait for
   * this AND `isSynced`, so it adopts the fully-loaded Y.Doc (persisted offline
   * edits + relay state) rather than a partial one.
   */
  isIdbSynced: boolean;
  /**
   * Whether the views have adopted this session's Y.Doc: the page list, shapes
   * and name now come from it, and edits flow into it (DSK-194). Set once per
   * session by the adopt in `useCollaborationSync`, cleared on teardown. Code
   * that writes into a document it has only just opened must wait for this: a
   * write before the adopt is replaced by it.
   */
  isAdopted: boolean;
  /** Null when the relay didn't refuse the document in this session, or has synced it since. */
  joinRefusal: JoinRefusal | null;
  /**
   * Count of the refusals, and of the connections on which the document wasn't
   * joined for what an earlier one meant ({@link waitsToBeJoined}). As
   * `syncEpoch`, it's monotonic across sessions, so an effect that depends on
   * it runs for each one.
   */
  joinRefusals: number;
  /** Connection error message */
  error: string | null;
  /** Remote users currently viewing the document */
  remoteUsers: RemoteUser[];
  /** Current collaboration config */
  config: CollaborationConfig | null;
  /**
   * Monotonic counter bumped on every `startSession` — i.e. every time a NEW
   * `YjsDocument` instance is created (incl. `switchDocument`'s restart). React
   * effects that bind to the Y.Doc (registering `onShapeChange` etc.) depend on
   * this so they re-subscribe to the new instance; without it a `switchDocument`
   * restart (where `isActive` nets true→true) would leave callbacks registered
   * on the old, destroyed Y.Doc and remote changes would never reach the view.
   */
  sessionEpoch: number;
  /**
   * Whether the active canvas page has a per-user undo / redo step available
   * (JP-402). Reactive mirror of the YjsDocument's `UndoManager` stacks so the
   * toolbar buttons react in collab; refreshed via `onUndoStackChange` and reset on
   * teardown. False outside a session.
   */
  canUndoCanvas: boolean;
  canRedoCanvas: boolean;
}

/**
 * Collaboration store actions
 */
interface CollaborationActions {
  /** Start a collaboration session */
  startSession: (config: CollaborationConfig) => void;
  /** The workspace has the document now that it was asked to make: join it. */
  joinMade: () => void;
  /** Stop the current collaboration session and drop the relay connection and
   *  auth with it. For removing a workspace; signing out is `signOut`. */
  stopSession: () => void;
  /**
   * Sign out (DSK-320). An open workspace document keeps its engine, as one
   * opened while signed out has (JP-108): work on it goes into its Y.Doc, and
   * merges at the next sign-in. Without the engine it was saved whole, over
   * whatever the document had become since.
   *
   * Not one whose views don't follow its Y.Doc, unless they will without the
   * token: this device has its sync data, and the relay didn't refuse it. The
   * work on any other isn't in its Y.Doc. That one is saved whole, as before.
   */
  signOut: () => void;
  /**
   * Leave the current document but **stay signed in** to the relay. Tears down
   * the per-doc CRDT engine + WS (so the presence frame clears and you leave
   * the doc's awareness) while preserving `connectionStore` auth — so reopening
   * a relay doc reconnects with the existing token instead of falling back to
   * offline/re-login. Used when navigating from a relay doc to a local one.
   */
  leaveDocument: () => void;
  /**
   * Stop the provider's auto-reconnect loop and go offline (JP-237). The user
   * pressed "Cancel" on the reconnecting toast — they choose to stay offline
   * (the CRDT keeps working locally); the connection banner offers a manual
   * Reconnect. Keeps the doc engine + auth intact, only the socket retry stops.
   */
  cancelReconnect: () => void;
  /**
   * Manually retry the connection (JP-237) — the banner's "Reconnect". Clears the
   * terminal latch + the provider's attempt budget and connects immediately.
   */
  reconnectNow: () => void;
  /** Network went away (`navigator.onLine`) — drop the (likely dead) socket so the
   *  offline UI appears immediately and reconnect resumes. */
  handleNetworkOffline: () => void;
  /** Network returned — retry the connection immediately. */
  handleNetworkOnline: () => void;
  /** Tab became visible / window refocused (JP-420) — refresh a near-expiry
   *  token, revive a stuck reconnect, and probe a possibly-zombie socket. */
  handleAppWake: () => void;

  // Local -> Remote sync
  /** Sync a shape change to remote peers */
  syncShape: (shape: Shape) => void;
  /** Sync multiple shapes to remote peers */
  syncShapes: (shapes: Shape[]) => void;
  /** Sync a shape deletion to remote peers */
  syncDeleteShape: (shapeId: string) => void;
  /** Sync shape order to remote peers */
  syncShapeOrder: (order: string[]) => void;
  /** Sync a reference add/update to peers via the `references` Y.Map (JP-89). */
  syncReference: (item: CSLItem) => void;
  /** Sync a reference deletion to peers. */
  syncDeleteReference: (id: string) => void;
  /** Sync the active citation style to peers (`metadata.citationStyle`). */
  syncReferenceStyle: (style: CitationStyle) => void;
  /** Sync a field add/update to peers via the `fields` Y.Map (Phase 3b). */
  syncField: (field: Field) => void;
  /** Sync a field deletion to peers. */
  syncDeleteField: (name: string) => void;
  /** Sync a prose page add/update (tab metadata) to peers via the `prosePages`
   *  Y.Map (JP-339). */
  syncProsePage: (meta: ProsePageMeta) => void;
  /** Sync a prose page deletion (tab removal) to peers. */
  syncDeleteProsePage: (id: string) => void;
  /** Sync the prose tab order to peers (`prosePageOrder` Y.Array). */
  syncProsePageOrder: (order: string[]) => void;
  /** Sync a canvas page add/update (tab metadata) to peers via the `canvasPages`
   *  Y.Map (JP-339). */
  syncCanvasPage: (meta: CanvasPageMeta) => void;
  /** Sync a canvas page deletion (tab removal) to peers. */
  syncDeleteCanvasPage: (id: string) => void;
  /** Sync the canvas tab order to peers (`canvasPageOrder` Y.Array). */
  syncCanvasPageOrder: (order: string[]) => void;
  /**
   * Sync the document name (a rename) to peers via the Y.Doc `metadata` map
   * (CRDT-native rename, so it propagates + persists like shapes rather than
   * via the REST path that `isCollabContentDoc` suppresses). Bumps
   * `updatedAt` so the relay's flatten can tell a fresh CRDT rename from a
   * stale title vs an out-of-band REST rename.
   */
  syncDocumentName: (name: string) => void;
  /**
   * Sync the document's tags (JP-388) to peers via the Y.Doc `metadata` map —
   * the tags counterpart of `syncDocumentName`. Whole-array LWW; bumps
   * `updatedAt` so the relay's flatten adopts the fresh value over a stale
   * CRDT copy after an out-of-band REST tag edit.
   */
  syncDocumentTags: (tags: string[]) => void;
  /**
   * Sync one document setting (DSK-246) to peers via the Y.Doc `settings` map,
   * per key; `undefined` removes it.
   */
  syncDocumentSetting: (key: string, value: SettingValue | undefined) => void;

  // Prose (CRDT-native programmatic writes, JP-193)
  /**
   * Append prose blocks to a page's `prose:<pageId>` CRDT fragment as a
   * `programmatic` write (merge-safe; preserves existing content). The single
   * safe path for injectors/auto-gen to write collab prose without a mounted
   * editor — stores stay read-only projections.
   */
  appendProse: (pageId: string, docJSON: JSONContent) => void;
  /** Replace a page's prose with a merge-safe CRDT diff (`programmatic` write). */
  setProse: (pageId: string, docJSON: JSONContent) => void;

  // Canvas undo/redo (JP-402)
  /** Undo this user's last canvas edit on the active page (collab). */
  undoCanvas: () => void;
  /** Redo this user's last undone canvas edit on the active page (collab). */
  redoCanvas: () => void;

  // Document switching
  /** Switch to a different document for CRDT sync */
  switchDocument: (docId: string) => void;

  // Presence
  /** Update local cursor position */
  updateCursor: (x: number, y: number) => void;
  /** Update local selection */
  updateSelection: (shapeIds: string[]) => void;

  // Internal
  /** Set connection status (internal) */
  _setConnectionStatus: (status: ConnectionStatus) => void;
  /** Set synced state (internal) */
  _setSynced: (synced: boolean) => void;
  /** Record a completed sync handshake: isSynced=true + syncEpoch++ (internal) */
  _markSyncedHandshake: () => void;
  /** Set IndexedDB-loaded state (internal) */
  _setIdbSynced: (synced: boolean) => void;
  /** Set adopted state (internal; the adopt in useCollaborationSync) */
  _setAdopted: (adopted: boolean) => void;
  /** Set error (internal) */
  _setError: (error: string | null) => void;
  /** Update remote users (internal) */
  _updateRemoteUsers: (users: Map<number, AwarenessUserState>) => void;

  // Access to internals (for document store integration)
  /** Get the YjsDocument instance */
  getYjsDocument: () => YjsDocument | null;
  /** Get the UnifiedSyncProvider instance */
  getSyncProvider: () => UnifiedSyncProvider | null;
}

/**
 * Internal state (not in Zustand to avoid serialization issues)
 */
let yjsDoc: YjsDocument | null = null;
let syncProvider: UnifiedSyncProvider | null = null;
/**
 * Local CRDT persistence for the shared Y.Doc (JP-108 step 3). Loads the doc's
 * persisted Yjs state from IndexedDB at session start and persists every update,
 * so offline edits survive reload and reconcile via the normal sync handshake
 * instead of being clobbered. Room-keyed per relay+doc.
 */
let idbPersistence: IndexeddbPersistence | null = null;
let relayClient: RelayClient | null = null;
let connectionUnsubscribe: (() => void) | null = null;
let awarenessUnsubscribe: (() => void) | null = null;
let directoryUnsubscribe: (() => void) | null = null;
/**
 * JP-420: one silent refresh-and-retry per WS auth rejection, rate-limited so
 * a relay that keeps refusing fresh tokens (revocation lag, clock skew) can't
 * drive a mint-reject loop against the cloud.
 */
let lastWsAuthRefreshAt = 0;
const WS_AUTH_REFRESH_COOLDOWN_MS = 30_000;

/** JP-420 wake handling: refresh on wake when the token is inside this window
 *  (matches the expiry monitor's 10-min warning threshold), and keep a quick
 *  wake-recovery toast-free for this grace period. */
const TOKEN_WAKE_REFRESH_WINDOW_MS = 10 * 60 * 1000;
const WAKE_RECOVERY_GRACE_MS = 3_000;
/** JP-402: unsubscribe from the YjsDocument undo-stack change feed. */
let undoStackUnsubscribe: (() => void) | null = null;

/** The last stale pairing reported, so a burst of dropped writes warns once. */
let staleBindingReported: string | null = null;

/**
 * The Y.Doc a store→CRDT write may target (DSK-192): the session's document,
 * but only while it is still the document the editor has open.
 *
 * A document switch that forgets to leave the session would otherwise route
 * the new document's pages, shapes, fields, references and name into the
 * PREVIOUS document: live for its collaborators, and persisted by the relay.
 * On a mismatch the write is dropped (the local stores keep the edit) and the
 * pairing is reported once.
 */
function syncTarget(boundDocId: string | undefined): YjsDocument | null {
  if (!yjsDoc) return null;
  // Without a reader (unit tests that never load the persistence store) the
  // guard stands aside.
  if (!hasOpenDocumentIdSource()) return yjsDoc;
  const openDocId = readOpenDocumentId();
  if (openDocId === boundDocId) return yjsDoc;
  const pairing = `${boundDocId ?? '(none)'} -> ${openDocId ?? '(unsaved)'}`;
  if (staleBindingReported !== pairing) {
    staleBindingReported = pairing;
    console.warn(
      `[collab] Dropped a sync write: the session is bound to ${boundDocId ?? 'no document'}, ` +
        `but ${openDocId ?? 'an unsaved document'} is open (DSK-192).`,
    );
  }
  return null;
}

/**
 * Whether an editor bound to `doc` still speaks for the open document (DSK-230):
 * `doc` is the session's Y.Doc, and the session's document is the one open.
 *
 * The reverse of `syncTarget`, for CRDT→store writes. A prose editor mirrors its
 * fragment by page id, and most documents share `rt-page-1`. One whose session has
 * ended can still report an update, which would replace the text of whichever
 * document is open by then.
 */
export function isOpenSessionDoc(doc: Doc): boolean {
  return yjsDoc?.getDoc() === doc && syncTarget(useCollaborationStore.getState().config?.documentId) !== null;
}

/**
 * Cursor + selection broadcasts are throttled to the device's collab cadence
 * (JP-101) — a ~30fps cap on capable devices, slower on low-power ones — so
 * the relay isn't flooded with one awareness update per pointer move. Created
 * once at module load so the throttle window persists across calls; the bodies
 * read `syncProvider` lazily so a reconnect's new provider is picked up.
 * Trailing edge is on, so the final resting position/selection is never lost.
 */
const broadcastCadenceMs = getAdaptiveBudget().cursorBroadcastMs;
const broadcastCursor = throttle(
  (x: number, y: number) => {
    syncProvider?.updateCursor(x, y);
  },
  { interval: broadcastCadenceMs, leading: true, trailing: true }
);
const broadcastSelection = throttle(
  (shapeIds: string[]) => {
    syncProvider?.updateSelection(shapeIds);
  },
  { interval: broadcastCadenceMs, leading: true, trailing: true }
);

/**
 * Drop the relay session and prompt re-auth — the fallback when a silent
 * token refresh isn't possible (no refresher registered, or it failed).
 * Mirrors the original 401 handling.
 */
function dropSessionWithToast(): void {
  useConnectionStore.getState().setToken(null, null);
  useConnectionStore.getState().setUser(null);
  void clearJwt();
  useNotificationStore
    .getState()
    .error('Session expired — please log in again.', { category: 'permanent' });
}

/**
 * End the live connection: its socket, its token's renewal and who's present.
 * The document's engine (its Y.Doc and the room that keeps it) doesn't need it.
 */
function endConnection(): void {
  // Destroying the per-doc WS flips the connection to `disconnected`; this is an
  // intentional transition (leave / switch / sign-out), so mute the generic
  // connection-loss toast. A `startSession` right after (switch/reopen) extends
  // the window to also mute its "Reconnected" toast.
  muteConnectionToasts();

  // Stop the token-expiry monitor started in startSession.
  stopTokenExpirationMonitor();

  // Unsubscribe from awareness changes before destroying the provider.
  if (awarenessUnsubscribe) {
    awarenessUnsubscribe();
    awarenessUnsubscribe = null;
  }

  if (directoryUnsubscribe) {
    directoryUnsubscribe();
    directoryUnsubscribe = null;
  }

  if (connectionUnsubscribe) {
    connectionUnsubscribe();
    connectionUnsubscribe = null;
  }
  relayClient = null;

  if (syncProvider) {
    syncProvider.destroy();
    syncProvider = null;
  }

  usePresenceStore.getState().setLocalUser(null);
  usePresenceStore.getState().clearRemoteUsers();
}

/**
 * Tell the others in the document who this is, and the caret and badges here
 * with them. Said again whenever it changes: the relay confirms the id after the
 * session starts, and the directory that holds the name may load later still.
 */
function announceLocalUser(userId: string): void {
  const { id, name, color } = localPresence(userId);
  syncProvider?.setLocalAwareness({ id, name, color });
  usePresenceStore.getState().setLocalUser({ userId: id, name, color });
}

/** Signed out: no relay provider, document list or identity. */
function dropRelayIdentity(): void {
  useRelayDocumentStore.getState().setProvider(null);
  useRelayDocumentStore.getState().clearRelayDocuments();
  useConnectionStore.getState().reset();
}

/** Signed out: the workspace's collections and style profiles go with it. */
function dropWorkspaceLibraries(): void {
  // Leaving the workspace: its collections go, with what's known of them, so
  // they don't bleed into the next session or local-only use (JP-366). Local
  // (personal) collections are kept.
  leaveWorkspaceCollections();
  // JP-301: same for style profiles, so the next workspace pulls its own.
  leaveWorkspaceProfiles();
}

/**
 * Tear down the live session's per-document CRDT engine + WS provider and reset
 * the doc-level store state. Shared by `stopSession` and `leaveDocument` so the
 * two teardown paths can't drift.
 *
 * `preserveAuth` is the only difference: a full stop (`stopSession`) clears the
 * relay identity via `connectionStore.reset()`; an intentional **doc-leave** (`leaveDocument`)
 * keeps it (token/host/user) so the user stays signed in and reopening a relay
 * doc reconnects with the token rather than dropping to offline/re-login.
 *
 * Note: destroying the WS provider flips `connectionStore.status` to
 * `disconnected` regardless (the live WS is gone) — `preserveAuth` only governs
 * the durable identity (token), not the momentary connection status.
 */
function teardownSession(
  set: (partial: Partial<CollaborationState>) => void,
  opts: { preserveAuth: boolean },
): void {
  // A new document that is left goes on in the background, once another one is open.
  const left = useCollaborationStore.getState().config?.documentId;
  if (left && isBeingMade(left)) queueMicrotask(() => void finishMaking(left));

  // JP-402: stop mirroring the (about-to-be-destroyed) Y.Doc's undo stacks.
  if (undoStackUnsubscribe) {
    undoStackUnsubscribe();
    undoStackUnsubscribe = null;
  }

  // Presence goes too: you've left the document either way.
  endConnection();

  // Detach local persistence. `destroy()` closes the IndexedDB connection but
  // leaves the persisted data on disk (it's the durability store), so the next
  // session reloads it.
  if (idbPersistence) {
    void idbPersistence.destroy();
    idbPersistence = null;
  }

  if (yjsDoc) {
    yjsDoc.destroy();
    yjsDoc = null;
  }
  staleBindingReported = null;
  refusedJoin = null; // another session asks for itself
  clearNotLive();

  if (opts.preserveAuth) {
    // Intentional doc-leave, staying signed in: KEEP the relay document list +
    // provider so the relay docs don't vanish from the browser (JP-190). The
    // provider (a RestDocumentProvider) holds its own RelayClient ref with the
    // still-valid token, so listing keeps working over REST even though the live
    // WS is gone; the `connectionUnsubscribe`/`relayClient` cleanup above is
    // unconditional, so reopening rebuilds them with no subscription leak.
  } else {
    dropRelayIdentity();
  }

  set({
    isActive: false,
    connectionStatus: 'disconnected',
    // syncEpoch deliberately survives teardown (monotonic — see its doc).
    isSynced: false,
    isIdbSynced: false,
    isAdopted: false,
    joinRefusal: null,
    error: null,
    remoteUsers: [],
    config: null,
    canUndoCanvas: false,
    canRedoCanvas: false,
  });
}

/**
 * Collaboration store for managing real-time sync.
 */
export const useCollaborationStore = create<CollaborationState & CollaborationActions>()(
  (set, get) => ({
    // Initial state
    isActive: false,
    connectionStatus: 'disconnected',
    isSynced: false,
    syncEpoch: 0,
    isIdbSynced: false,
    isAdopted: false,
    joinRefusal: null,
    joinRefusals: 0,
    error: null,
    remoteUsers: [],
    config: null,
    sessionEpoch: 0,
    canUndoCanvas: false,
    canRedoCanvas: false,

    startSession: (config: CollaborationConfig) => {
      // Bringing a session up is an intentional transition (sign-in / doc-switch
      // / reopen) — mute the connect/reconnect toasts for its connect→auth round
      // trip. An unexpected drop's auto-reconnect goes through the provider, not
      // here, so genuine "Reconnected" toasts are unaffected.
      muteConnectionToasts();

      // JP-340: tell pageStore that a live collab session owns loading the active
      // page's shapes into `documentStore` (via the YjsDocument rebind in
      // useCollaborationSync), so `setActivePage` defers its own page-shape load —
      // avoiding a stale/empty flash before the rebind. Once the views follow the
      // Y.Doc, as the rebind effect: until then nothing else would load the page,
      // and the one before stayed on the canvas (DSK-318). Registered lazily here
      // (not at module top level) to avoid a circular-init hazard with the
      // pageStore import.
      registerCollabOwnsActivePageLoad(() => {
        const { isActive, isAdopted } = useCollaborationStore.getState();
        return isActive && isAdopted;
      });

      // Stop any existing session
      if (get().isActive) {
        get().stopSession();
      }
      // The document is opening, also after a sign-out, which had no session to end.
      clearNotLive();

      // Set host info in connection store
      useConnectionStore.getState().setHost({
        address: new URL(config.serverUrl).host,
        url: config.serverUrl,
      });

      // Create Yjs document. The Y.Doc clientID is Yjs's random per-instance
      // default (JP-172) — NOT keyed off documentId; doc identity is the relay
      // room below, not the clientID.
      yjsDoc = new YjsDocument();

      // JP-402: mirror the per-page UndoManager stacks into reactive state so the
      // toolbar undo/redo buttons react in collab. A fresh Y.Doc has empty stacks;
      // the controller fires this on every tracked edit, undo/redo, and page switch.
      set({ canUndoCanvas: false, canRedoCanvas: false });
      undoStackUnsubscribe = yjsDoc.onUndoStackChange(() => {
        const doc = yjsDoc;
        set({
          canUndoCanvas: doc ? doc.canUndo() : false,
          canRedoCanvas: doc ? doc.canRedo() : false,
        });
      });

      // JP-108 step 3: attach local CRDT persistence BEFORE the provider connects.
      // Room is scoped per relay+doc (matching the cache/queue relay-tagging, JP-117)
      // so the same doc on a different relay can't bleed. y-indexeddb loads any
      // persisted state into the Y.Doc; `isIdbSynced` gates the view adopt so it
      // waits for the persisted offline edits to load. Browser-only (skips under
      // jsdom/tests). The relay preserves CRDT identity (JP-108 step 1) + JP-172
      // gave random clientIDs, so this no longer corrupts merges.
      get()._setIdbSynced(false);
      if (typeof indexedDB !== 'undefined') {
        const idbRoom = collabIdbRoom(config.serverUrl, config.documentId);
        idbPersistence = new IndexeddbPersistence(idbRoom, yjsDoc.getDoc());
        idbPersistence.whenSynced
          .then(() => get()._setIdbSynced(true))
          .catch((e) => {
            console.warn('[collab][idb] load failed:', e);
            get()._setIdbSynced(true); // unblock adopt; fall back to relay state
          });
      } else {
        get()._setIdbSynced(true); // no IndexedDB → nothing to wait for
      }
      // Nor is there for a document that was made just now, and somebody may be typing in it already.
      if (config.isNew) get()._setIdbSynced(true);

      // The local engine is live now — Y.Doc + y-indexeddb + the view binding
      // (which activates on `isActive`) — independent of any connection. Edits
      // are CRDT ops from here, so anything typed offline/pre-sign-in is captured
      // and persisted, then merges on connect (JP-108 step 3). Set this BEFORE
      // attaching the provider so the engine doesn't depend on the network.
      // Bump `sessionEpoch` so the view effects re-bind to this fresh
      // YjsDocument — a switchDocument restart nets isActive true→true and would
      // otherwise leave onShapeChange registered on the old, destroyed instance.
      // JP-341: bind the guard to the page the relay hydrates — the doc's current
      // (just-loaded) active page. Captured here, before any user page-switch, so
      // a later switch is detectable as "off the relay's page" (→ view-only).
      set({
        isActive: true,
        config,
        error: null,
        sessionEpoch: get().sessionEpoch + 1,
      });

      // Only attach the WS provider when we have a token. A token-less provider
      // would no-auth-join → get rejected → fire the "this document isn't syncing
      // — saved locally only" toast while the user edits offline pre-sign-in.
      // The provider attaches on sign-in (a later `startSession` with a token)
      // onto this same live Y.Doc.
      if (!config.token) return;

      // Create unified sync provider
      syncProvider = new UnifiedSyncProvider(yjsDoc.getDoc(), {
        url: config.serverUrl,
        documentId: config.documentId,
        token: config.token,
        onStatusChange: (status, error) => {
          get()._setConnectionStatus(status);

          // The relay took the token and only has no room for a live
          // connection. Everything over REST still works, so the workspace
          // stays signed in while the provider waits, and through each try.
          if (useConnectionStore.getState().workspaceFull) {
            const relayDocs = useRelayDocumentStore.getState();
            if (!relayDocs.authenticated) relayDocs.setAuthenticated(true);
            return;
          }

          if (error) {
            get()._setError(error);
          }

          // Update relay document store connection status
          const isConnected = status === 'connected' || status === 'authenticated';
          useRelayDocumentStore.getState().setHostConnected(isConnected);
          if (error) {
            useRelayDocumentStore.getState().setError(`Connection: ${error}`);
          } else if (isConnected) {
            useRelayDocumentStore.getState().setError(null);
          }
        },
        onSynced: () => {
          // Fires once per connection that completes sync step 2 (the
          // provider's internal flag resets on drop), so this is exactly one
          // epoch bump per completed handshake (JP-423).
          get()._markSyncedHandshake();
        },
        onAuthenticated: (success, user) => {
          useRelayDocumentStore.getState().setAuthenticated(success);

          // JP-420: a WS auth rejection gets ONE silent refresh + immediate
          // retry (no-op until a refresher is registered). Cooldown-latched so
          // a relay that keeps refusing fresh tokens can't loop mints.
          if (!success && Date.now() - lastWsAuthRefreshAt >= WS_AUTH_REFRESH_COOLDOWN_MS) {
            lastWsAuthRefreshAt = Date.now();
            void attemptTokenRefresh().then((refreshed) => {
              if (refreshed) syncProvider?.retryNow();
            });
          }

          // The document isn't joined on this connection by itself: ask what the workspace has of it now.
          if (success && waitsToBeJoined()) set((state) => ({ joinRefusals: state.joinRefusals + 1 }));

          // The relay's word on who this is, and the directory that names them.
          // (Its `username` is the account id: tokens carry no name.)
          if (success && user) {
            config.user.id = user.id;
            announceLocalUser(user.id);
            void useWorkspaceDirectory.getState().ensureLoaded();
          }

          // If a relay doc was selected at startup but couldn't be loaded
          // (server wasn't up yet), reattach now that we're authenticated.
          // Then explicitly drain the offline sync queue and push any
          // unsynced in-session edits, so a save fires on connect — not only
          // on the next edit (JP-106 follow-up).
          //
          // SyncStateManager's autoProcessOnReconnect hook also fires on the
          // connectionStore status flip to 'authenticated'. Since JP-123 the
          // provider sets relayDocumentStore.authenticated (via setAuthenticated
          // above) BEFORE flipping that status, so the generic hook now sees a
          // ready provider and replays on its own. This block stays as the
          // explicit on-connect orchestration (reattach → drain THIS relay's
          // queue → push unsynced edits); the queue drain overlaps the generic
          // hook harmlessly — processQueueForHost no-ops while already syncing
          // or when the queue is empty.
          if (success) {
            // Replay only this relay's queued entries — not another relay's
            // (JP-117). `config.serverUrl` is the relay we just authenticated to.
            const replayRelayId = useConnectionStore.getState().host?.address;
            void reattachAwaitingRelayDocument()
              .then(() =>
                replayRelayId
                  ? getSyncStateManager().processQueueForHost(replayRelayId)
                  : undefined,
              )
              .then(() => syncCurrentDocToRelayOnConnect())
              // JP-237: re-push blobs added while offline (collab docs skip the
              // upload when disconnected). Server-deduped, so a no-op if present.
              .then(() => uploadCollabBlobsOnConnect())
              .catch((e) => console.warn('[collab] on-connect relay sync failed:', e));
          }
        },
        onDocumentEvent: (event: DocEvent) => {
          useRelayDocumentStore.getState().handleDocumentEvent(event);
        },
        onError: (error: string, docId: string | null) => handleRelayJoinError(error, docId),
        shouldJoinDocument: (docId: string) => {
          // Don't fire a JOIN_DOC for a local-only document; the relay will
          // reject it. Relay docs ('remote') and offline-cached relay docs
          // ('cached') are valid join targets. Unknown ids (e.g. a doc not
          // yet registered at startup) default to allowed.
          const record = useDocumentRegistry.getState().getRecord(docId);
          if ((record && record.type === 'local') || waitsToBeJoined()) return false;
          // What this device has of a new one goes into its Y.Doc before the workspace's blank one does.
          return !isBeingMade(docId) || get().isAdopted;
        },
      });

      // Set up awareness change handler
      awarenessUnsubscribe = syncProvider.onAwarenessChange((users) => {
        get()._updateRemoteUsers(users);
      });

      // Say who this is from the first message, by the token's own id: the
      // caller's `user` is a placeholder on every path that restores a session
      // or switches documents, and others saw it ("You") for good.
      config.user.id = userFromRelayToken(config.token)?.id ?? config.user.id;
      announceLocalUser(config.user.id);
      directoryUnsubscribe = useWorkspaceDirectory.subscribe((state, prev) => {
        if (state.members !== prev.members) announceLocalUser(config.user.id);
      });

      // Build the REST client + adapter so the relay document store
       // routes CRUD through HTTP rather than the WS multiplexer. The
       // WS provider still owns CRDT sync, awareness, and auth — see
       // Slice E.2 plan for the split.
      const restBaseUrl = wsUrlToHttpOrigin(config.serverUrl);
      relayClient = new RelayClient({
        baseUrl: restBaseUrl,
        ...(config.token !== undefined ? { token: config.token } : {}),
        // JP-127: on desktop this routes through the reqwest-backed Tauri HTTP
        // plugin (the webview's libsoup fetch throttles large uploads to
        // 15–80 KB/s); on web it's the native fetch. Resolved lazily on first
        // request, so construction stays synchronous.
        fetchImpl: relayFetch,
        onUnauthorized: () => {
          // JP-100: try a silent token refresh first (no-op until a
          // TokenRefresher is registered — see tokenRefresh.ts). On success the
          // fresh token is already committed and the next request carries it;
          // otherwise fall back to dropping the session and prompting re-auth.
          void attemptTokenRefresh().then((refreshed) => {
            if (!refreshed) dropSessionWithToast();
          });
        },
      });
      // Mirror JWT updates from the connection store (set by the WS
      // auth path) into the REST client + on-disk cache so the next
      // REST call carries the freshest bearer and a browser refresh
      // can pre-fill the login form.
      connectionUnsubscribe = useConnectionStore.subscribe((state) => {
        relayClient?.setToken(state.token ?? undefined);
        // JP-420: the WS provider's token is frozen at construction — mirror
        // refreshed tokens in so the next reconnect handshake authenticates
        // with the fresh credential, not the stale one.
        if (state.token) syncProvider?.setToken(state.token);
        // Zustand subscribers can't be async; persistence is best-effort and
        // the in-memory store is the source of truth (last-write-wins).
        void saveConnection(restBaseUrl, state.token);
      });
      // Seed the REST client from the SESSION's own token (the same one the WS
      // provider uses), NOT `connectionStore.token`. The internal `stopSession`
      // at the top of `startSession` resets the connection store, so on an
      // engine-only→authenticated transition (Stage 2: an engine-only session is
      // live before sign-in) `connectionStore.token` is transiently null here —
      // seeding from it would leave the REST client unauthenticated (401 on
      // /api/docs) even though the WS authenticated fine. `config.token` is
      // always set in this block (the token-less path returned early above).
      relayClient.setToken(config.token ?? undefined);
      void saveConnection(restBaseUrl, config.token ?? null);

      useRelayDocumentStore
        .getState()
        .setProvider(new RestDocumentProvider(relayClient));

      // Connect
      syncProvider.connect();

      // JP-100: proactively refresh (or warn) as the token nears expiry, only
      // while a session is active. `attemptTokenRefresh` is a no-op until a
      // refresher is registered; the expiry warning toast is wired regardless.
      startTokenExpirationMonitor({
        // Also while there's no room: a lapsed token can't be renewed.
        isActive: () => isRelayAuthenticated() || useConnectionStore.getState().workspaceFull !== null,
        onTokenExpiring: () => {
          void attemptTokenRefresh();
        },
        onTokenExpired: () => {
          void attemptTokenRefresh().then((refreshed) => {
            if (!refreshed) dropSessionWithToast();
          });
        },
      });
    },

    joinMade: () => syncProvider?.resync(),

    stopSession: () => {
      // Tear down the doc engine AND drop the relay identity.
      teardownSession(set, { preserveAuth: false });
      dropWorkspaceLibraries();
    },

    signOut: () => {
      const { isActive, isAdopted, isIdbSynced, config } = get();
      // Without the token, the views follow the sync data this device has.
      const willFollow = config && isIdbSynced && yjsDoc?.hasAnyShapes() === true && isKnownToRelay(config.documentId);
      if (!isActive || !config || !(isAdopted || willFollow)) {
        get().stopSession();
        // It stays open, and what it's missing can't come without a sign-in.
        if (config) setNotLive(config.documentId, 'not-here-yet');
        return;
      }
      endConnection();
      dropRelayIdentity();
      // From here it's a session started without a token.
      const { token: _token, ...withoutToken } = config;
      useConnectionStore.getState().setHost({
        address: new URL(config.serverUrl).host,
        url: config.serverUrl,
      });
      // `isSynced` stays, as when a connection drops: an empty page can be written in.
      set({ config: withoutToken, connectionStatus: 'disconnected', joinRefusal: null, error: null, remoteUsers: [] });
      dropWorkspaceLibraries();
    },

    leaveDocument: () => {
      // Leave the doc but stay signed in: same teardown, but keep the relay
      // token/host/user so reopening a relay doc reconnects authenticated.
      //
      // DSK-289: destroying the per-document socket reports "disconnected",
      // which clears `relayDocumentStore.authenticated` (setHostConnected). So
      // from a local document the editor acted signed out of the workspace (the
      // New menu's workspace items went dark) while it held a usable token. Read
      // the session's REST endpoint and whether it was signed in first, then
      // stand the REST-only session back up: the state a boot onto a local
      // document has, token renewal included.
      const { config } = get();
      const restBase = config?.serverUrl ? wsUrlToHttpOrigin(config.serverUrl) : null;
      // A new document's socket may not be up yet: the one that asked for it is.
      const wasSignedIn = useRelayDocumentStore.getState().authenticated || isBeingMade(config?.documentId);
      // The teardown keeps the token (preserveAuth), so whether the session
      // carries on is known before it.
      const token = useConnectionStore.getState().token;
      if (wasSignedIn && restBase && token && relaySessionUsable()) {
        // DSK-308: the socket's close isn't the workspace going offline, so
        // its documents stay live rather than becoming offline copies.
        getSyncStateManager().keepingWorkspaceSession(() => teardownSession(set, { preserveAuth: true }));
        standUpRestProvider(restBase, token, { fetchList: false });
      } else {
        teardownSession(set, { preserveAuth: true });
      }
    },

    cancelReconnect: () => {
      // User chose to stop retrying (Cancel on the reconnecting toast). Halt the
      // provider's auto-reconnect loop (clears its backoff timer) and latch the
      // offline phase so the banner takes over. Engine + auth stay intact; the
      // CRDT keeps working locally and a manual Reconnect can resume.
      syncProvider?.disconnect();
      markReconnectCancelled();
    },

    reconnectNow: () => {
      // Manual retry (banner "Reconnect"): un-latch terminal + reset the attempt
      // budget and connect immediately. No-op on the socket if no provider is
      // live — the banner also opens the quick-connect menu for a full re-pair.
      clearReconnectTerminal();
      syncProvider?.retryNow();
    },

    handleNetworkOffline: () => {
      // The OS reported the network went away (JP-237 navigator.onLine). A dead
      // socket may not fire `onclose` for 30–120s, so proactively drop it →
      // disconnected → reconnect, making the offline UI appear immediately.
      syncProvider?.dropForReconnect();
    },

    handleNetworkOnline: () => {
      // Network came back — retry immediately rather than waiting on backoff.
      clearReconnectTerminal();
      syncProvider?.retryNow();
    },

    handleAppWake: () => {
      // Waking from background (JP-420): the PWA's socket may have died
      // without `onclose`, reconnect may have gone terminal while throttled,
      // and the short-lived token may have crossed its expiry — none of which
      // the online/offline events cover (the network never "changed").
      //
      // Token first: refresh when expired or inside the warning window. Also
      // covers the REST-only state — the expiry monitor only checks while a
      // WS session is 'authenticated'.
      const remaining = getTokenTimeRemaining();
      const { token, host } = useConnectionStore.getState();
      if (token && remaining !== null && remaining <= TOKEN_WAKE_REFRESH_WINDOW_MS) {
        void (syncProvider || !host ? attemptTokenRefresh() : renewRestSession(wsUrlToHttpOrigin(host.url)));
      }

      if (!syncProvider) return;

      const status = useConnectionStore.getState().status;
      const looksConnected =
        status === 'authenticated' || status === 'connecting' || status === 'authenticating';
      if (!looksConnected) {
        // Silent-when-fast: mute the reconnect toast for a grace window so a
        // quick wake-recovery shows zero UI (the "Reconnected" toast is
        // already conditional on a shown reconnecting toast). Honest-when-not:
        // while still down, the retry cycle keeps flipping status
        // (connecting → disconnected/error), so the first flip after the mute
        // lapses surfaces the normal reconnecting toast.
        muteConnectionToasts(WAKE_RECOVERY_GRACE_MS);
        clearReconnectTerminal();
        syncProvider.retryNow();
      } else {
        // Looks connected — but a backgrounded socket can be a zombie. An
        // immediate heartbeat forces the verdict (echo, or close + reconnect).
        syncProvider.nudgeLiveness();
      }
    },

    syncShape: (shape: Shape) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setShape(shape);
      }
    },

    syncShapes: (shapes: Shape[]) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setShapes(shapes);
      }
    },

    syncDeleteShape: (shapeId: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.deleteShape(shapeId);
      }
    },

    syncShapeOrder: (order: string[]) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setShapeOrder(order);
      }
    },

    syncReference: (item: CSLItem) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setReference(item);
      }
    },

    syncDeleteReference: (id: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.deleteReference(id);
      }
    },

    syncReferenceStyle: (style: CitationStyle) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setReferenceStyle(style);
      }
    },

    syncField: (field: Field) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setField(field);
      }
    },

    syncDeleteField: (name: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.deleteField(name);
      }
    },

    syncProsePage: (meta: ProsePageMeta) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setProsePage(meta);
      }
    },

    syncDeleteProsePage: (id: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.deleteProsePage(id);
      }
    },

    syncProsePageOrder: (order: string[]) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setProsePageOrder(order);
      }
    },

    syncCanvasPage: (meta: CanvasPageMeta) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setCanvasPage(meta);
      }
    },

    syncDeleteCanvasPage: (id: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.deleteCanvasPage(id);
      }
    },

    syncCanvasPageOrder: (order: string[]) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setCanvasPageOrder(order);
      }
    },

    syncDocumentName: (name: string) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        // Stored under `title` in the metadata map (the relay seeds it from the
        // doc `name` on hydrate and flattens it back). `updatedAt` lets the
        // relay order this against a possibly-concurrent REST rename.
        doc.setMetadata({ title: name, updatedAt: Date.now() });
      }
    },

    syncDocumentTags: (tags: string[]) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        // Same shape as the rename above: metadata-map write + `updatedAt`
        // bump so the relay flatten adopts it (JP-388).
        doc.setMetadata({ tags, updatedAt: Date.now() });
      }
    },

    syncDocumentSetting: (key: string, value: SettingValue | undefined) => {
      const doc = syncTarget(get().config?.documentId);
      if (doc) {
        doc.setSetting(key, value);
      }
    },

    appendProse: (pageId: string, docJSON: JSONContent) => {
      const doc = syncTarget(get().config?.documentId);
      if (!doc) return;
      // Tag as `programmatic` (JP-192) — distinct from a keystroke, but still a
      // real authored write. The CRDT fragment is the truth; a mounted editor
      // (if any) live-reflects it, and richTextPages stays a pure projection.
      mutateDocument('programmatic', () => doc.appendProse(pageId, docJSON));
    },

    setProse: (pageId: string, docJSON: JSONContent) => {
      const doc = syncTarget(get().config?.documentId);
      if (!doc) return;
      mutateDocument('programmatic', () => doc.setProse(pageId, docJSON));
    },

    undoCanvas: () => {
      yjsDoc?.undo();
    },

    redoCanvas: () => {
      yjsDoc?.redo();
    },

    switchDocument: (docId: string) => {
      // Per-doc engine RESTART (JP-108 step 3, Stage 2). The old implementation
      // cleared the CRDT in place (`yjsDoc.clear()`) and re-joined on the same
      // Y.Doc. That is unsafe now that `y-indexeddb` is attached (Stage 1):
      // `clear()` persists the EMPTY state into the *current* doc's room, wiping
      // its offline edits, and a single Y.Doc can't be keyed to two rooms. So we
      // tear the session down and start a fresh one for the new doc — new Y.Doc,
      // new `host:docId` room, correct persistence — carrying the live token so
      // an online collaborator stays connected across the switch.
      //
      // Always restarts, even when `docId` equals the current doc: that's how a
      // just-promoted local→relay doc (DocumentBrowser) forces a real JOIN_DOC
      // now that the relay has a record of it.
      const config = get().config;
      if (!config) return;

      // Freshest token: the auth path / refresh updates connectionStore; fall
      // back to the config's original. `undefined` → engine-only restart.
      const conn = useConnectionStore.getState();
      const token = conn.token ?? config.token;
      const tokenExpiresAt = conn.tokenExpiresAt;
      // Another workspace's document isn't joined with this one's token (DSK-320).
      const joins = token && !belongsToAnotherWorkspace(docId, token);

      // Leave the current doc but KEEP the relay identity, provider, and
      // document list across the switch (preserveAuth). A full `stopSession`
      // here cleared the relay doc list — `clearRelayDocuments` drops remote
      // *and* cached entries — which online was masked by the follow-up
      // `startSession`→`fetchDocumentList`, but offline there's nothing to
      // refetch, so every other cached doc vanished when opening one.
      get().leaveDocument();

      // `leaveDocument` preserves the token; re-assert the freshest one (auth /
      // refresh updates connectionStore) before `startSession` so its REST-client
      // seed + token monitor pick it up across the switch.
      if (token) {
        useConnectionStore.getState().setToken(token, tokenExpiresAt);
      }

      get().startSession({
        serverUrl: config.serverUrl,
        documentId: docId,
        ...(joins ? { token } : {}),
        // A placeholder: the session says who you are from the token.
        user: { id: 'pending', name: 'You', color: '#4a90d9' },
      });
    },

    updateCursor: (x: number, y: number) => {
      broadcastCursor(x, y);
    },

    updateSelection: (shapeIds: string[]) => {
      broadcastSelection(shapeIds);
    },

    _setConnectionStatus: (status: ConnectionStatus) => {
      set({ connectionStatus: status });
    },

    _setSynced: (synced: boolean) => {
      set({ isSynced: synced });
    },

    _markSyncedHandshake: () => {
      refusedJoin = null;
      const { config, joinRefusal } = get();
      // The refusal marked it in the registry as well.
      if (config && joinRefusal !== null) useDocumentRegistry.getState().setSyncState(config.documentId, 'synced');
      set((state) => ({ isSynced: true, joinRefusal: null, syncEpoch: state.syncEpoch + 1 }));
    },

    _setIdbSynced: (synced: boolean) => {
      set({ isIdbSynced: synced });
    },

    _setAdopted: (adopted: boolean) => {
      set({ isAdopted: adopted });
      // It's here now. That its content was lost is for the workspace to settle.
      if (adopted && get().joinRefusal !== 'content-lost') clearNotLive();
    },

    _setError: (error: string | null) => {
      set({ error });
    },

    _updateRemoteUsers: (users: Map<number, AwarenessUserState>) => {
      const remoteUsers: RemoteUser[] = [];
      users.forEach((user, clientId) => {
        remoteUsers.push({ ...user, clientId });
      });
      set({ remoteUsers });

      // Sync to presenceStore for optimized presence rendering
      usePresenceStore.getState().syncRemoteUsers(users);
    },

    getYjsDocument: () => yjsDoc,
    getSyncProvider: () => syncProvider,
  })
);

// ============ Relay session liveness (JP-123 / JP-199) ============
//
// `isRelayAuthenticated()` means only "token accepted on a live WS" — NOT that
// the active doc is joined + CRDT-synced. JP-123 showed those differ: a relay
// switch can be `authenticated` while the target doc isn't synced yet. These
// selectors are the STRICTER "the active doc is actually live-synced" signal.
//
// Which to use:
//   - token-scoped concerns (permissions, REST save, doc listing, the sign-in
//     indicator, reconnect gating) → `isRelayAuthenticated` / `useIsRelayAuthenticated`.
//   - "this doc is synced and safe to treat as a live collaborator" → these.

/**
 * Imperative: token accepted on a live WS AND the active doc has CRDT-synced.
 * `isSynced` here is the session-level flag on purpose: "live" = authed NOW
 * (via `isRelayAuthenticated`) + synced at least once this session. Per-
 * connection freshness is `syncEpoch`'s job (JP-423), not this predicate's.
 */
export function isRelaySessionLive(): boolean {
  const collab = useCollaborationStore.getState();
  return isRelayAuthenticated() && collab.isActive && collab.isSynced;
}

/** Reactive variant of {@link isRelaySessionLive} for React components. */
export function useIsRelaySessionLive(): boolean {
  const authed = useConnectionStore((s) => s.status === 'authenticated');
  const isActive = useCollaborationStore((s) => s.isActive);
  const isSynced = useCollaborationStore((s) => s.isSynced);
  return authed && isActive && isSynced;
}

/**
 * The document the relay last said it doesn't know, until one syncs (DSK-318).
 * The registry's mark doesn't last: the document list resets it, and so does
 * going offline.
 */
let refusedJoin: string | null = null;

/** Whether `docId` is in the workspace, as far as we know: the relay hasn't refused it. */
export function isKnownToRelay(docId: string): boolean {
  return refusedJoin !== docId && isCollabContentDoc(docId);
}

/**
 * Whether the open document isn't joined by itself. The workspace had lost it,
 * and the views show this device's copy, not its Y.Doc. What comes with a join
 * changes them at once, so the copy is kept apart first (`refusedDocument.ts`).
 */
export function waitsToBeJoined(): boolean {
  const { isAdopted, joinRefusal } = useCollaborationStore.getState();
  return !isAdopted && joinRefusal !== null && joinRefusal !== 'refused';
}

/**
 * Handle a relay JOIN_DOC error frame. Extracted from the inline provider
 * `onError` so it's unit-testable (the UnifiedSyncProvider mock discards the
 * options object). The relay gives three distinct signals:
 *
 *   - ERR_DELETED (JP-375): a definitive tombstone — the doc was really deleted
 *     (or restored under a new id). Strand our local copy to Trash so a returning
 *     offline editor never merges a stale Y.Doc back.
 *   - ERR_VIEW_FORBIDDEN (JP-370): read access was revoked (un-shared / removed
 *     from the workspace). The doc still exists globally but is inaccessible to
 *     us — strand it, with the single 'access-revoked' toast.
 *   - ERR_UNKNOWN_DOC: the relay's in-memory index has no record. This is
 *     AMBIGUOUS and frequently TRANSIENT — a cold/un-hydrated workspace index, or
 *     a JWKS cold-start auth blip after a relay redeploy, emits it for a doc that
 *     still exists. JP-395: never strand on it (doing so fake-deleted live docs
 *     and evicted the cache). A genuine deletion arrives as ERR_DELETED, above.
 */
export function handleRelayJoinError(error: string, docId: string | null): void {
  if (isUnknownDocError(error)) {
    refusedJoin = docId;
    if (docId && useCollaborationStore.getState().config?.documentId === docId) {
      // What an earlier one meant stands until the workspace says otherwise.
      useCollaborationStore.setState(({ joinRefusal, joinRefusals }) => ({
        joinRefusal: joinRefusal === null || joinRefusal === 'back' ? 'refused' : joinRefusal,
        joinRefusals: joinRefusals + 1,
      }));
    }
  }
  if (isDeletedDocError(error) && docId) {
    const record = useDocumentRegistry.getState().getRecord(docId);
    if (record) {
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(docId);
    }
    return;
  }
  if (isViewForbiddenError(error) && docId) {
    const record = useDocumentRegistry.getState().getRecord(docId);
    if (record) {
      useRelayDocumentStore
        .getState()
        .strandOrDemoteDeletedDoc(docId, undefined, 'access-revoked');
    }
    return;
  }
  if (isUnknownDocError(error) && docId) {
    const record = useDocumentRegistry.getState().getRecord(docId);
    const connectedRelayAddress = useConnectionStore.getState().host?.address;
    if (record && isForeignRelayDoc(record, connectedRelayAddress)) {
      // JP-308: the doc belongs to a DIFFERENT relay than the one we're connected
      // to — this relay rejecting the JOIN is expected and NOT a deletion. Keep
      // the remote record intact (edits queue under the doc's home relay, JP-117).
      return;
    }
    if (record?.type === 'local') {
      // A local-only doc was never meant to sync; a JOIN reject is expected (and
      // should have been gated upstream by shouldJoinDocument). Stay silent.
      return;
    }
    if (record && (record.type === 'remote' || record.type === 'cached')) {
      // JP-395: ERR_UNKNOWN_DOC on the doc's OWN home relay is ambiguous and
      // usually transient (a cold/un-hydrated index, or a JWKS cold-start blip
      // after a relay redeploy) — it self-heals once auth/the index recovers.
      // Do NOT strand/trash the doc (that was the fake-deletion bug). Mark the
      // card not-syncing; it clears when the next JOIN syncs. No toast — a
      // transient blip shouldn't alarm the user. A real deletion would have
      // arrived as ERR_DELETED (handled above).
      useDocumentRegistry.getState().setSyncState(docId, 'error');
      return;
    }
    // No record at all (a diverged / never-promoted id) — a persistent condition,
    // so keep the gentle non-destructive hint that edits are local-only.
    useDocumentRegistry.getState().setSyncState(docId, 'error');
    useNotificationStore
      .getState()
      .warning(
        'This document isn’t syncing — the relay has no record of it. ' +
          'Your changes are saved locally only.',
      );
  }
}

/**
 * Subscribe to remote shape changes.
 * Returns unsubscribe function.
 *
 * This should be called from the document store to integrate CRDT changes.
 */
export function subscribeToRemoteChanges(
  onShapeChange: (added: Shape[], updated: Shape[], removed: string[]) => void,
  onOrderChange: (order: string[]) => void
): () => void {
  const store = useCollaborationStore.getState();
  const yjsDoc = store.getYjsDocument();

  if (!yjsDoc) {
    return () => {};
  }

  const unsubShape = yjsDoc.onShapeChange(onShapeChange);
  const unsubOrder = yjsDoc.onOrderChange(onOrderChange);

  return () => {
    unsubShape();
    unsubOrder();
  };
}

/**
 * Initialize CRDT with existing document state.
 * Call this when starting collaboration on an existing document.
 */
export function initializeCRDTFromState(
  shapes: Shape[],
  order: string[]
): void {
  const doc = syncTarget(useCollaborationStore.getState().config?.documentId);
  if (doc) {
    doc.initializeFromState(shapes, order);
  }
}

/**
 * Whether `docId` is the document of an active collaboration session — i.e. its
 * content is owned by the relay-mediated CRDT (and the relay's own persistence,
 * JP-36 + JP-108), so the client must NOT also REST-save/queue it. Doing so
 * would replay an LWW snapshot that clobbers the merge, and would bump
 * `serverVersion` (invalidating the relay's binary Y.Doc sidecar → prose +
 * identity loss). See JP-108 "relay sole writer".
 *
 * Deliberately does NOT require `isSynced`: an offline (unsynced) edit must also
 * stay off the REST queue, or the clobber returns on reconnect. Nor does a
 * refusal by the relay make an exception. Saved whole, this device's copy
 * replaced newer work, or became a new document, this person's own, where the
 * workspace had none any more. What is done about one that can't go live is in
 * `refusedDocument.ts`.
 */
export function isCollabContentDoc(docId: string): boolean {
  const { isActive, config } = useCollaborationStore.getState();
  return isActive && config?.documentId === docId;
}

/**
 * Whether the views have everything the workspace does of the open document,
 * now: they follow its Y.Doc, and that is in sync on this connection.
 */
export function isInStep(docId: string): boolean {
  const { isAdopted, getSyncProvider } = useCollaborationStore.getState();
  return isCollabContentDoc(docId) && isAdopted && getSyncProvider()?.isSynced() === true;
}

// Re-export types for backwards compatibility
export type { ConnectionStatus } from '../store/connectionStore';
export type { AwarenessUserState } from './UnifiedSyncProvider';

export default useCollaborationStore;
