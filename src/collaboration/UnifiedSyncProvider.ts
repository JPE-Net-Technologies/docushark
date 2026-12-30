/**
 * Unified Sync Provider
 *
 * Single WebSocket provider that handles all collaboration functionality:
 * - CRDT sync via Yjs (shapes, order, metadata)
 * - Awareness/presence (cursors, selections)
 * - Document operations (list, get, save, delete)
 * - Authentication (in-band relay app token via MESSAGE_AUTH)
 *
 * Replaces separate SyncProvider and DocumentSyncProvider with unified architecture.
 *
 * Phase 14.1 Collaboration Overhaul
 */

import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

import {
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_PARAM,
  MESSAGE_SYNC,
  MESSAGE_SYNC_CHUNK,
  MESSAGE_SYNC_CHUNK_ACK,
  MESSAGE_AWARENESS,
  MESSAGE_AUTH,
  MESSAGE_AUTH_RESPONSE,
  MESSAGE_DOC_EVENT,
  MESSAGE_JOIN_DOC,
  MESSAGE_ERROR,
  MESSAGE_HEARTBEAT,
  encodeMessage,
  decodePayload,
  isDeletedDocError,
  isRateLimitError,
  isUnknownDocError,
  isViewForbiddenError,
  type AuthResponse,
  type DocEvent,
  type ErrorResponse,
  type JoinDocRequest,
} from './protocol';

import { useConnectionStore, type ConnectionStatus, type AuthenticatedUser } from '../store/connectionStore';
import { WORKSPACE_FULL_REASONS, workspaceFullFrom, type WorkspaceFull } from './workspaceFull';

// ============ JP-309: large-update chunking ============

/** Conservative default until the relay advertises its cap on AUTH_RESPONSE. */
const DEFAULT_MAX_MESSAGE_SIZE = 1024 * 1024; // 1 MiB (matches relay default)
/** Payload bytes per MESSAGE_SYNC_CHUNK fragment — well under the 1 MiB cap. */
const CHUNK_PAYLOAD_BYTES = 256 * 1024;

/**
 * How long outbound document updates wait to be merged into one SYNC frame
 * (DSK-35). The relay's per-workspace write bucket counts frames, and one frame
 * per update threw a long drag (an update per pointer move) over it within
 * seconds. 50 ms caps a client at 20 frames a second, and is shorter than
 * anything a collaborator can see.
 */
export const SYNC_COALESCE_MS = 50;

// ============ Types ============

/** Awareness user state */
export interface AwarenessUserState {
  id: string;
  name: string;
  color: string;
  cursor?: { x: number; y: number };
  selection?: string[];
}

/** Unified provider options */
export interface UnifiedSyncProviderOptions {
  /** WebSocket URL (e.g., ws://localhost:9876/ws) */
  url: string;
  /** Document ID for CRDT room */
  documentId: string;
  /** Relay app token (RS256 JWT) sent in-band as MESSAGE_AUTH. */
  token?: string | undefined;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean | undefined;
  /** Reconnect delay in ms (default: 1000) */
  reconnectDelay?: number | undefined;
  /** Max reconnect attempts (default: 10) */
  maxReconnectAttempts?: number | undefined;
  /** Whether to add jitter to reconnect delays (default: true, disable for testing) */
  reconnectJitter?: boolean | undefined;
  // Callbacks
  /** Called when connection status changes */
  onStatusChange?: ((status: ConnectionStatus, error?: string) => void) | undefined;
  /** Called when CRDT is synced */
  onSynced?: (() => void) | undefined;
  /** Called when authentication completes */
  onAuthenticated?: ((success: boolean, user?: AuthenticatedUser) => void) | undefined;
  /** Called when document event received */
  onDocumentEvent?: ((event: DocEvent) => void) | undefined;
  /**
   * Called when the relay sends a MESSAGE_ERROR frame (connection stays
   * open). `docId` is the doc currently joined when the error arrived, if
   * any. Used to surface a rejected JOIN_DOC (ERR_UNKNOWN_DOC) so the user
   * knows their edits are local-only rather than silently not syncing.
   */
  onError?: ((error: string, docId: string | null) => void) | undefined;
  /**
   * Guard consulted before sending a JOIN_DOC frame. Return false to skip
   * joining (e.g. for a local-only doc that the relay has no record of), so
   * the client doesn't fire a doomed join that the relay rejects. Defaults
   * to always-join.
   */
  shouldJoinDocument?: ((docId: string) => boolean) | undefined;
  /** It syncs a document that isn't the open one, so the app doesn't show this connection as its own. */
  isInBackground?: boolean | undefined;
}

/** Resolved options with defaults applied (no undefined values) */
interface ResolvedSyncProviderOptions {
  url: string;
  documentId: string;
  token: string;
  autoReconnect: boolean;
  reconnectDelay: number;
  maxReconnectAttempts: number;
  reconnectJitter: boolean;
  onStatusChange: (status: ConnectionStatus, error?: string) => void;
  onSynced: () => void;
  onAuthenticated: (success: boolean, user?: AuthenticatedUser) => void;
  onDocumentEvent: (event: DocEvent) => void;
  onError: (error: string, docId: string | null) => void;
  shouldJoinDocument: (docId: string) => boolean;
  isInBackground: boolean;
}

// ============ UnifiedSyncProvider ============

/**
 * UnifiedSyncProvider manages all WebSocket-based collaboration.
 *
 * Single connection handles:
 * - Yjs CRDT sync (MESSAGE_SYNC)
 * - Awareness/presence (MESSAGE_AWARENESS)
 * - Authentication (MESSAGE_AUTH → MESSAGE_AUTH_RESPONSE)
 * - Document operations (MESSAGE_DOC_*)
 */
export class UnifiedSyncProvider {
  private doc: Y.Doc;
  private options: ResolvedSyncProviderOptions;
  private ws: WebSocket | null = null;
  private awareness: awarenessProtocol.Awareness;

  private status: ConnectionStatus = 'disconnected';
  private synced = false;
  private authenticated = false;
  /**
   * Relay's inbound per-message cap (JP-309), advertised on AUTH_RESPONSE. Any
   * outbound SYNC frame larger than this is split into MESSAGE_SYNC_CHUNK
   * fragments. Defaults to the pre-advertisement value until auth completes.
   */
  private maxMessageSize = DEFAULT_MAX_MESSAGE_SIZE;
  /** Local updates waiting to be merged into one SYNC frame (DSK-35). */
  private pendingUpdates: Uint8Array[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  /** Set by `destroy()`: the provider never connects again (DSK-312). */
  private destroyed = false;

  /**
   * Liveness heartbeat (JP-237). A silently-dropped socket (wifi off, relay
   * process dies, proxy idle-kill) never fires `onclose`, so without this the
   * client believes it's still connected for the full TCP timeout (30–120s).
   * We ping on an interval and expect the relay to echo within a deadline.
   */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  /** True once the relay has echoed at least one heartbeat — only THEN do we
   *  enforce the deadline, so an older relay that ignores the frame can't cause
   *  a false disconnect (feature detection in lieu of a PROTOCOL_VERSION bump). */
  private heartbeatSupported = false;

  /**
   * Recovery from dropped SYNC frames (DSK-210). The relay answers an over-quota
   * frame with ERR_RATE_LIMIT and otherwise forgets it, so a dropped handshake
   * would leave this connection unsynced (and the document read-only) until a
   * reconnect, and a dropped update would never reach the relay. After a backoff
   * we re-join, so the relay's own SyncStep1 pulls back what it missed, and
   * re-request its state. A watchdog does the same for a handshake that goes
   * unanswered.
   */
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private resyncAttempts = 0;
  private lastResyncRequestAt = 0;

  /** Current document ID for CRDT routing */
  private currentDocId: string | null = null;

  constructor(doc: Y.Doc, options: UnifiedSyncProviderOptions) {
    this.doc = doc;
    this.options = {
      url: options.url,
      documentId: options.documentId,
      token: options.token ?? '',
      autoReconnect: options.autoReconnect ?? true,
      reconnectDelay: options.reconnectDelay ?? 1000,
      maxReconnectAttempts: options.maxReconnectAttempts ?? 10,
      reconnectJitter: options.reconnectJitter ?? true,
      onStatusChange: options.onStatusChange ?? (() => {}),
      onSynced: options.onSynced ?? (() => {}),
      onAuthenticated: options.onAuthenticated ?? (() => {}),
      onDocumentEvent: options.onDocumentEvent ?? (() => {}),
      onError: options.onError ?? (() => {}),
      shouldJoinDocument: options.shouldJoinDocument ?? (() => true),
      isInBackground: options.isInBackground ?? false,
    };

    // Create awareness instance
    this.awareness = new awarenessProtocol.Awareness(doc);

    // Set up document update handler
    this.doc.on('update', this.handleDocumentUpdate);

    // Set up awareness update handler
    this.awareness.on('update', this.handleAwarenessUpdate);

    // A hidden page may never come back: send what is waiting (DSK-35).
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.flushUpdates);
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  // ============ Connection ============

  /** Get current connection status */
  getStatus(): ConnectionStatus {
    return this.status;
  }

  /** Check if CRDT is synced */
  isSynced(): boolean {
    return this.synced;
  }

  /** Check if authenticated */
  isAuthenticated(): boolean {
    return this.authenticated;
  }

  /** Check if ready (connected and authenticated) */
  isReady(): boolean {
    return this.status === 'authenticated' && this.authenticated;
  }

  /** Connect to the WebSocket server */
  connect(): void {
    // A destroyed provider never comes back (DSK-312).
    if (this.ws || this.destroyed) {
      return;
    }

    this.setStatus('connecting');

    try {
      // Build URL with document ID and protocol version negotiation
      const url = new URL(this.options.url);
      url.searchParams.set('doc', this.options.documentId);
      url.searchParams.set(PROTOCOL_VERSION_PARAM, String(PROTOCOL_VERSION));

      this.ws = new WebSocket(url.toString());
      this.ws.binaryType = 'arraybuffer';

      this.ws.onopen = this.handleOpen;
      this.ws.onmessage = this.handleMessage;
      this.ws.onclose = this.handleClose;
      this.ws.onerror = this.handleError;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Connection failed';
      console.error('[UnifiedSyncProvider] Connection error:', errorMsg);
      this.setStatus('error', errorMsg);
      this.scheduleReconnect();
    }
  }

  /** Disconnect from the WebSocket server */
  disconnect(): void {
    // What is waiting goes out before the socket closes (DSK-35).
    this.flushUpdates();
    this.clearReconnectTimeout();
    this.closeSocket();
    this.setStatus('disconnected');
  }

  /** Give the socket up. The caller says what the connection's status is now. */
  private closeSocket(): void {
    this.stopHeartbeat();
    this.cancelResync();

    if (this.ws) {
      // We're done with this socket, so its late events stay with it
      // (DSK-312). A socket closed while still connecting fails: the browser
      // fires `error`, then `close`. Still attached, the error set the status
      // to `error` (signing the workspace's REST session out), and the close,
      // no longer seeing `disconnected`, scheduled a reconnect that opened a
      // new socket for the document just left.
      const ws = this.ws;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
      this.ws = null;
    }

    this.synced = false;
    this.authenticated = false;
  }

  /**
   * Manual reconnect (user pressed "Reconnect"): clear any pending backoff, reset
   * the attempt budget so a gave-up state gets a fresh set of retries, and connect
   * immediately. No-op if a socket is already open/connecting (`connect()` guards
   * on an existing `ws`).
   */
  retryNow(): void {
    this.clearReconnectTimeout();
    this.reconnectAttempts = 0;
    this.show((connection) => connection.resetReconnectAttempts());
    this.connect();
  }

  /**
   * Adopt a fresher relay app token (JP-420 silent refresh). The provider's
   * token is otherwise frozen at construction, so a token refreshed mid-session
   * would never reach the AUTH frame of the next (re)connect — the WS would
   * re-authenticate with the stale credential and 401 right after a refresh
   * succeeded. Takes effect on the next handshake; an already-authenticated
   * socket keeps its session.
   */
  setToken(token: string): void {
    this.options.token = token;
  }

  /** Destroy the provider and clean up */
  destroy(): void {
    this.destroyed = true;
    this.disconnect();

    this.doc.off('update', this.handleDocumentUpdate);
    this.awareness.off('update', this.handleAwarenessUpdate);
    this.awareness.destroy();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.flushUpdates);
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  // ============ Awareness/Presence ============

  /** Get the awareness instance */
  getAwareness(): awarenessProtocol.Awareness {
    return this.awareness;
  }

  /** Set who the local user is, keeping the pointer and selection already shared. */
  setLocalAwareness(state: Partial<AwarenessUserState>): void {
    const user = (this.awareness.getLocalState()?.['user'] as AwarenessUserState) ?? {};
    this.awareness.setLocalStateField('user', { ...user, ...state });
  }

  /** Update cursor position */
  updateCursor(x: number, y: number): void {
    const currentState = this.awareness.getLocalState();
    const user = (currentState?.['user'] as AwarenessUserState) ?? {};
    this.awareness.setLocalStateField('user', { ...user, cursor: { x, y } });
  }

  /** Update selection */
  updateSelection(shapeIds: string[]): void {
    const currentState = this.awareness.getLocalState();
    const user = (currentState?.['user'] as AwarenessUserState) ?? {};
    this.awareness.setLocalStateField('user', { ...user, selection: shapeIds });
  }

  /** Get all remote users' awareness states */
  getRemoteUsers(): Map<number, AwarenessUserState> {
    const result = new Map<number, AwarenessUserState>();
    const states = this.awareness.getStates();

    states.forEach((state, clientId) => {
      if (clientId === this.doc.clientID) return;
      const userState = state['user'];
      if (userState) {
        result.set(clientId, userState as AwarenessUserState);
      }
    });

    return result;
  }

  /** Subscribe to awareness changes */
  onAwarenessChange(callback: (users: Map<number, AwarenessUserState>) => void): () => void {
    const handler = () => callback(this.getRemoteUsers());
    this.awareness.on('change', handler);
    return () => this.awareness.off('change', handler);
  }

  // ============ Document Operations ============
  //
  // As of 20.3 Slice E.2 (Commit 3), document CRUD (list/get/save/
  // delete/share/transfer) is no longer multiplexed over this WS.
  // Those operations live on `RelayClient` (REST) and are wired into
  // the store via `RestDocumentProvider`. The WS keeps SYNC,
  // AWARENESS, AUTH, JOIN_DOC, and DOC_EVENT broadcasts.

  /** Join a document for CRDT routing. Returns whether a JOIN_DOC was sent. */
  joinDocument(docId: string): boolean {
    // Updates waiting belong to the document joined until now (DSK-35).
    this.flushUpdates();
    this.currentDocId = docId;

    // Don't fire a JOIN_DOC the relay is guaranteed to reject (e.g. a
    // local-only doc it has no record of). Avoids a doomed round-trip and
    // the misleading silent-rejection path.
    if (!this.options.shouldJoinDocument(docId)) {
      return false;
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      const request: JoinDocRequest = { docId };
      const data = encodeMessage(MESSAGE_JOIN_DOC, request);
      this.ws.send(data);
      return true;
    }
    return false;
  }

  /**
   * Sync again, after sending what's waiting. When `onSynced` says that it has,
   * the relay has read everything that was sent before.
   */
  requestSync(): void {
    this.synced = false;
    this.resync();
  }

  /** Leave current document */
  leaveDocument(): void {
    this.flushUpdates();
    this.currentDocId = null;
  }

  // ============ Private: Connection Handlers ============

  /** Tell the app how its connection is, if this is the one that it shows. */
  private show(tell: (connection: ReturnType<typeof useConnectionStore.getState>) => void): void {
    if (!this.options.isInBackground) tell(useConnectionStore.getState());
  }

  private setStatus(status: ConnectionStatus, error?: string, workspaceFull?: WorkspaceFull): void {
    this.status = status;

    // Update connection store
    this.show((connection) => connection.setStatus(status, error, workspaceFull));

    this.options.onStatusChange?.(status, error);
  }

  private handleOpen = (): void => {
    this.setStatus('connected');
    this.reconnectAttempts = 0;
    this.show((connection) => connection.resetReconnectAttempts());

    // Authenticate in-band if we have a relay app token.
    if (this.options.token) {
      this.setStatus('authenticating');
      this.show((connection) => connection.setAuthMethod('token'));
      this.sendAuth(this.options.token);
    } else {
      this.show((connection) => connection.setAuthMethod('none'));
    }

    // Join document FIRST - this sets current_doc_id on server for routing
    // Must happen before sending any CRDT messages
    const docToJoin = this.currentDocId ?? this.options.documentId;
    if (docToJoin) {
      this.joinDocument(docToJoin);
    }

    // Send initial CRDT sync step 1 (now routed to correct document)
    this.sendSyncStep1();

    // DSK-210: a handshake the relay drops is retried, not waited on forever.
    this.armHandshakeWatchdog();

    // Send initial awareness
    this.sendAwarenessUpdate();

    // Begin liveness heartbeats now the socket is open (JP-237).
    this.startHeartbeat();
  };

  private handleMessage = (event: MessageEvent): void => {
    const data = event.data as ArrayBuffer;
    const arr = new Uint8Array(data);

    if (arr.length === 0) return;

    const msgType = arr[0]!;

    switch (msgType) {
      case MESSAGE_SYNC:
        this.handleSyncMessage(arr);
        break;
      case MESSAGE_AWARENESS:
        this.handleAwarenessMessage(arr);
        break;
      case MESSAGE_AUTH_RESPONSE:
        this.handleAuthResponse(data);
        break;
      case MESSAGE_DOC_EVENT:
        this.handleDocEvent(data);
        break;
      case MESSAGE_ERROR:
        this.handleErrorMessage(data);
        break;
      case MESSAGE_SYNC_CHUNK_ACK:
        // JP-309: the relay reassembled + applied a chunked update we sent. The
        // local delta lives durably in the Y.Doc/y-indexeddb and the broadcast
        // path already informs peers, so this is just a delivery confirmation.
        break;
      case MESSAGE_HEARTBEAT:
        // JP-237: the relay echoed our heartbeat — the socket is alive. Clear the
        // pong-deadline and (once supported is observed) keep enforcing it.
        this.handleHeartbeatPong();
        break;
      default:
        // Unknown message type, ignore
        break;
    }
  };

  private handleClose = (_event: CloseEvent): void => {
    // Nothing can be sent now; the reconnect's sync exchange carries these
    // changes, as it carries any made while the socket is closed (DSK-35).
    this.dropPendingUpdates();
    this.ws = null;
    this.synced = false;
    this.authenticated = false;
    this.stopHeartbeat();
    this.cancelResync();

    if (this.status !== 'disconnected') {
      this.setStatus('disconnected');
      this.scheduleReconnect();
    }
  };

  private handleError = (): void => {
    console.error('[UnifiedSyncProvider] WebSocket error');
    this.setStatus('error', 'WebSocket error');
  };

  // ============ Private: CRDT Sync ============

  /**
   * Send a SYNC frame, transparently splitting it into MESSAGE_SYNC_CHUNK
   * fragments when it exceeds the relay's inbound cap (JP-309) — so a large
   * offline-reconnect update is delivered + merged rather than dropped into a
   * reconnect loop. The reassembled bytes are byte-identical, so the relay's
   * CRDT merge is unchanged.
   */
  private sendSyncFrame(frame: Uint8Array): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    if (frame.length <= this.maxMessageSize) {
      this.ws.send(frame);
      return;
    }
    const msgId = new Uint8Array(16);
    crypto.getRandomValues(msgId);
    const total = Math.ceil(frame.length / CHUNK_PAYLOAD_BYTES);
    for (let seq = 0; seq < total; seq++) {
      const start = seq * CHUNK_PAYLOAD_BYTES;
      const slice = frame.subarray(start, Math.min(start + CHUNK_PAYLOAD_BYTES, frame.length));
      const out = new Uint8Array(25 + slice.length);
      out[0] = MESSAGE_SYNC_CHUNK;
      out.set(msgId, 1);
      // Big-endian seq/total to match the relay's u32::from_be_bytes.
      const view = new DataView(out.buffer);
      view.setUint32(17, seq, false);
      view.setUint32(21, total, false);
      out.set(slice, 25);
      this.ws.send(out);
    }
  }

  private handleDocumentUpdate = (update: Uint8Array, origin: unknown): void => {
    // Don't send updates that originated from the server
    if (origin === this) return;

    // A closed socket sends nothing: the reconnect's sync exchange carries it.
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    // Merged with the others in the window, then sent as one frame (DSK-35).
    this.pendingUpdates.push(update);
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(this.flushUpdates, SYNC_COALESCE_MS);
    }
  };

  /** Send the waiting updates, merged, as one SYNC frame (DSK-35). */
  private flushUpdates = (): void => {
    const updates = this.pendingUpdates;
    this.dropPendingUpdates();
    if (updates.length === 0 || this.ws?.readyState !== WebSocket.OPEN) return;
    const merged = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, merged);
    this.sendSyncFrame(encoding.toUint8Array(encoder));
  };

  private dropPendingUpdates(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingUpdates = [];
  }

  private handleVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') this.flushUpdates();
  };

  private handleAwarenessUpdate = ({ added, updated, removed }: {
    added: number[];
    updated: number[];
    removed: number[];
  }): void => {
    const changedClients = added.concat(updated).concat(removed);

    if (changedClients.includes(this.doc.clientID)) {
      this.sendAwarenessUpdate();
    }
  };

  private handleSyncMessage(data: Uint8Array): void {
    const decoder = decoding.createDecoder(data);
    decoding.readVarUint(decoder); // Skip message type

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);

    const syncMessageType = syncProtocol.readSyncMessage(
      decoder,
      encoder,
      this.doc,
      this
    );

    // Send response if needed. This is the offline-reconnect reply (the local
    // delta the server is missing) — the frame most likely to exceed the cap,
    // so it goes through the chunk-aware path (JP-309).
    if (encoding.length(encoder) > 1) {
      this.sendSyncFrame(encoding.toUint8Array(encoder));
    }

    // Mark as synced after sync step 2
    if (syncMessageType === syncProtocol.messageYjsSyncStep2 && !this.synced) {
      this.synced = true;
      this.options.onSynced?.();
    }
  }

  private handleAwarenessMessage(data: Uint8Array): void {
    const decoder = decoding.createDecoder(data);
    decoding.readVarUint(decoder); // Skip message type

    awarenessProtocol.applyAwarenessUpdate(
      this.awareness,
      decoding.readVarUint8Array(decoder),
      this
    );
  }

  private sendSyncStep1(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    this.sendSyncFrame(encoding.toUint8Array(encoder));
  }

  private sendAwarenessUpdate(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID])
    );
    this.ws.send(encoding.toUint8Array(encoder));
  }

  // ============ Private: Authentication ============

  private sendAuth(token: string): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    const data = encodeMessage(MESSAGE_AUTH, token);
    this.ws.send(data);
  }

  private handleAuthResponse(data: ArrayBuffer): void {
    try {
      const response = decodePayload<AuthResponse>(data);

      if (response.success) {
        this.authenticated = true;

        // JP-309: adopt the relay's advertised inbound cap so the chunk
        // threshold tracks its config rather than a drifting client constant.
        if (typeof response.maxMessageSize === 'number' && response.maxMessageSize > 0) {
          this.maxMessageSize = response.maxMessageSize;
        }

        const user: AuthenticatedUser | undefined = response.userId
          ? { id: response.userId, username: response.username ?? '', role: response.role ?? undefined }
          : undefined;

        this.show((connection) => connection.setUser(user ?? null));

        // JP-123: notify the auth listener BEFORE flipping connectionStore.status
        // to 'authenticated'. "Ready to operate" is a two-flag composite —
        // connectionStore.status === 'authenticated' AND a second flag the
        // onAuthenticated handler sets (relayDocumentStore.authenticated). Because
        // connectionStore notifies its subscribers *synchronously* inside
        // setStatus(), flipping status first would run those subscribers (e.g.
        // SyncStateManager's queue-replay hook) while the second flag was still
        // false — the benign-but-misleading "Cannot process queue: not connected".
        // Setting the dependent flag first makes readiness atomic from any
        // subscriber's view.
        this.options.onAuthenticated?.(true, user);

        this.setStatus('authenticated');
      } else {
        const error = response.error ?? 'Authentication failed';
        const full = workspaceFullFrom(error);
        if (full) {
          this.waitForRoom(full);
          return;
        }
        this.setStatus('error', error);
        this.options.onAuthenticated?.(false);
      }
    } catch (e) {
      console.error('[UnifiedSyncProvider] Failed to parse auth response:', e);
    }
  }

  /**
   * The workspace has no room for this connection. The relay took the token, so
   * this isn't a failed sign-in: leave the sign-in alone, give the socket up
   * (the relay would only hold it idle) and try again later.
   */
  private waitForRoom(full: WorkspaceFull): void {
    this.closeSocket();
    this.setStatus('error', WORKSPACE_FULL_REASONS[full], full);
    this.scheduleReconnect(true);
  }

  // ============ Private: Document Events ============

  private handleDocEvent(data: ArrayBuffer): void {
    try {
      const event = decodePayload<DocEvent>(data);
      this.options.onDocumentEvent?.(event);
    } catch (e) {
      console.error('[UnifiedSyncProvider] Failed to parse doc event:', e);
    }
  }

  // ============ Private: Error Frames ============

  /**
   * Handle a MESSAGE_ERROR frame from the relay. The connection stays open
   * (these are soft errors like a rejected JOIN_DOC or a rate-limited
   * write); we forward the code to `onError` so the app can surface it.
   */
  private handleErrorMessage(data: ArrayBuffer): void {
    try {
      const response = decodePayload<ErrorResponse>(data);
      console.warn('[UnifiedSyncProvider] Relay error frame:', response.error);
      // DSK-210: a dropped frame is recovered by re-syncing; a refused join is
      // final for this connection, so stop retrying it.
      if (isRateLimitError(response.error)) {
        this.scheduleResync();
      } else if (isJoinRefusal(response.error)) {
        this.cancelResync();
      }
      this.options.onError(response.error, this.currentDocId);
    } catch (e) {
      console.error('[UnifiedSyncProvider] Failed to parse error frame:', e);
    }
  }

  // ============ Liveness heartbeat (JP-237) ============

  /** How often the client pings the relay. */
  private static readonly HEARTBEAT_INTERVAL_MS = 15000;
  /** How long to wait for the relay's echo before declaring the socket dead. */
  private static readonly HEARTBEAT_PONG_TIMEOUT_MS = 5000;

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, UnifiedSyncProvider.HEARTBEAT_INTERVAL_MS);
  }

  private sendHeartbeat(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    // A previous ping is still outstanding when the next interval fires — only
    // possible if the deadline didn't fire yet; let the deadline handle it.
    if (this.pongTimer !== null) return;
    try {
      this.ws.send(new Uint8Array([MESSAGE_HEARTBEAT]));
    } catch {
      return; // send failed — the close/error handlers will take over
    }
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      // Only treat a missed echo as a dead socket once we know the relay speaks
      // heartbeat (feature detection) — otherwise an older relay would be wrongly
      // dropped every interval.
      if (this.heartbeatSupported && this.ws?.readyState === WebSocket.OPEN) {
        console.warn('[UnifiedSyncProvider] Heartbeat timed out — closing dead socket');
        this.ws.close(4000, 'heartbeat timeout');
      }
    }, UnifiedSyncProvider.HEARTBEAT_PONG_TIMEOUT_MS);
  }

  private handleHeartbeatPong(): void {
    this.heartbeatSupported = true;
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  // ============ Dropped-frame recovery (DSK-210) ============

  /** First re-sync delay after a dropped frame; doubles per attempt. */
  private static readonly RESYNC_BASE_DELAY_MS = 500;
  private static readonly RESYNC_MAX_DELAY_MS = 10000;
  /** A quiet spell this long since the last dropped frame starts the backoff over. */
  private static readonly RESYNC_QUIET_RESET_MS = 30000;
  /** How long a handshake may go unanswered before it is retried. */
  private static readonly HANDSHAKE_TIMEOUT_MS = 10000;

  /** Re-sync after a backoff. One re-sync is pending at a time. */
  private scheduleResync(): void {
    const now = Date.now();
    if (now - this.lastResyncRequestAt > UnifiedSyncProvider.RESYNC_QUIET_RESET_MS) {
      this.resyncAttempts = 0;
    }
    this.lastResyncRequestAt = now;
    if (this.resyncTimer !== null) return;

    const base = Math.min(
      UnifiedSyncProvider.RESYNC_BASE_DELAY_MS * Math.pow(2, this.resyncAttempts),
      UnifiedSyncProvider.RESYNC_MAX_DELAY_MS,
    );
    const delay = this.options.reconnectJitter
      ? Math.round(base * (0.8 + Math.random() * 0.4))
      : base;
    this.resyncAttempts++;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      this.resync();
    }, delay);
  }

  /**
   * Re-join and re-request state on the open socket. The relay answers the join
   * with its own SyncStep1, whose reply carries anything it missed, and answers
   * our SyncStep1 with its state. Also to try again after a refused join, which
   * isn't retried by itself (`refusedDocument.ts`).
   */
  resync(): void {
    const docId = this.currentDocId ?? this.options.documentId;
    if (!docId || !this.joinDocument(docId)) return;
    this.sendSyncStep1();
    if (!this.synced) this.armHandshakeWatchdog();
  }

  private armHandshakeWatchdog(): void {
    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (!this.synced) this.scheduleResync();
    }, UnifiedSyncProvider.HANDSHAKE_TIMEOUT_MS);
  }

  private cancelResync(): void {
    if (this.resyncTimer !== null) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = null;
    }
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  /**
   * Probe a possibly-zombie socket right now (JP-420 wake-from-background).
   * A backgrounded tab's socket can die without ever firing `onclose`, and
   * `connect()` early-returns while `this.ws` exists — so a wake can't recover
   * via `retryNow` alone. Firing an immediate heartbeat forces the verdict: a
   * live relay echoes within the pong deadline, a dead socket gets closed and
   * flows into the normal reconnect path. No-op when the socket isn't OPEN or
   * the relay never demonstrated heartbeat support (older relays would then
   * die on TCP timeout instead — acceptable fallback).
   */
  nudgeLiveness(): void {
    this.sendHeartbeat();
  }

  /**
   * Drop the socket because the OS reported the network went away (JP-237,
   * `navigator.onLine`). Closing routes through `handleClose` → `disconnected`
   * → `scheduleReconnect`, so the UI reflects offline immediately and reconnect
   * resumes when the network returns (or via `retryNow` on the `online` event).
   * Waiting for room in a full workspace there's no socket to drop, but the
   * network is what's missing now.
   */
  dropForReconnect(): void {
    if (this.ws) {
      this.ws.close(4001, 'network offline');
    } else if (useConnectionStore.getState().workspaceFull) {
      this.setStatus('disconnected');
    }
  }

  // ============ Private: Reconnection ============

  /** Maximum reconnect delay in ms (30 seconds) */
  private static readonly MAX_RECONNECT_DELAY = 30000;

  /**
   * Connect again after a wait. `calm`: at the longest one every time, for as
   * long as it takes, rather than a limited number of ever longer ones.
   */
  private scheduleReconnect(calm = false): void {
    if (!this.options.autoReconnect || this.destroyed) return;
    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.setStatus('error', 'Max reconnect attempts reached');
      return;
    }

    this.clearReconnectTimeout();

    // JP-420: while the tab is hidden, browser timer throttling makes retries
    // fire (and fail) on a schedule the user never sees — a backgrounded PWA
    // could burn the whole attempt budget into the terminal state before the
    // user returns. Retry at the capped cadence WITHOUT consuming attempts;
    // counting resumes once visible. (The wake watcher also retries eagerly on
    // visibilitychange, so a healthy network reconnects immediately on return.)
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const unhurried = calm || hidden;

    // Exponential backoff with cap
    const baseDelay = unhurried
      ? UnifiedSyncProvider.MAX_RECONNECT_DELAY
      : this.options.reconnectDelay * Math.pow(2, this.reconnectAttempts);
    const cappedDelay = Math.min(baseDelay, UnifiedSyncProvider.MAX_RECONNECT_DELAY);

    // Add jitter (±20%) to prevent thundering herd (can be disabled for testing)
    let delay: number;
    if (this.options.reconnectJitter) {
      const jitter = cappedDelay * (0.8 + Math.random() * 0.4);
      delay = Math.round(jitter);
    } else {
      delay = cappedDelay;
    }

    if (!unhurried) {
      this.reconnectAttempts++;
      this.show((connection) => connection.incrementReconnectAttempts());
    }

    console.log(`[UnifiedSyncProvider] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimeout = setTimeout(() => {
      this.connect();
    }, delay);
  }

  private clearReconnectTimeout(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }
}

/** A JOIN_DOC the relay refused outright: retrying the handshake won't change it. */
function isJoinRefusal(error: string): boolean {
  return isDeletedDocError(error) || isViewForbiddenError(error) || isUnknownDocError(error);
}

export default UnifiedSyncProvider;
