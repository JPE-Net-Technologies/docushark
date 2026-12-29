/**
 * Connection Store
 *
 * Centralized store for managing WebSocket connection state.
 * Used by UnifiedSyncProvider and consumed by UI components.
 *
 * Phase 14.1 Collaboration Overhaul
 */

import { useEffect, useReducer, useRef } from 'react';
import { create } from 'zustand';
import type { Notification, NotificationOptions } from './notificationStore';
import { rememberWorkspaceId } from './activeWorkspace';
import { workspaceIdFromRelayToken } from '../api/relayTokenUser';
import type { WorkspaceFull } from '../collaboration/workspaceFull';

// ============ Types ============

/** Connection status */
export type ConnectionStatus =
  | 'disconnected'  // Not connected
  | 'connecting'    // Attempting to connect
  | 'connected'     // WebSocket open, not yet authenticated
  | 'authenticating' // Sending credentials/token
  | 'authenticated' // Ready for operations
  | 'error';        // Connection or auth error

/**
 * High-level reconnect phase for the UI — distinct from the low-level
 * `ConnectionStatus`. Driven by the connection controller (NOT raw status flips),
 * so an intentional doc-leave/switch/sign-in never looks like an outage.
 *
 * - `online` — authenticated/healthy (or never-connected; no affordance).
 * - `reconnecting` — an unexpected drop the provider is auto-retrying; show the
 *   single updatable "reconnecting…" toast.
 * - `offline` — terminal: retries exhausted, auth rejected, or the user cancelled;
 *   show the connection banner (the toast is dismissed).
 */
export type ReconnectPhase = 'online' | 'reconnecting' | 'offline';

/** Authentication method */
export type AuthMethod = 'token' | 'credentials' | 'none';

/** Host connection info */
export interface HostInfo {
  /** Host address (e.g., "192.168.1.100:9876") */
  address: string;
  /** Full WebSocket URL */
  url: string;
  /** Host display name (if known) */
  name?: string;
}

/** Authenticated user info */
export interface AuthenticatedUser {
  id: string;
  username: string;
  role?: string | undefined;
}

/** Connection state */
interface ConnectionState {
  /** Current connection status */
  status: ConnectionStatus;
  /** Host we're connected/connecting to */
  host: HostInfo | null;
  /** Authentication method being used */
  authMethod: AuthMethod;
  /** Authenticated user (after successful auth) */
  user: AuthenticatedUser | null;
  /** JWT token (for reconnection) */
  token: string | null;
  /** Token expiration timestamp */
  tokenExpiresAt: number | null;
  /** Error message (if status is 'error') */
  error: string | null;
  /**
   * Set while the workspace has no room for this connection and the provider
   * keeps trying. It stays through each try, until one ends some other way.
   */
  workspaceFull: WorkspaceFull | null;
  /**
   * When this workspace last had no room, until it lets this person in. Leaving
   * the document clears `workspaceFull`, and makes no room.
   */
  refusedForRoomAt: number | null;
  /** Number of reconnection attempts */
  reconnectAttempts: number;
  /** Timestamp of last successful connection */
  lastConnectedAt: number | null;
  /** Whether auto-reconnect is enabled */
  autoReconnect: boolean;
  /** High-level reconnect phase for the UI (online/reconnecting/offline). */
  reconnectPhase: ReconnectPhase;
}

/** Connection actions */
interface ConnectionActions {
  /** Set connection status; `workspaceFull` when an error means there's no room */
  setStatus: (status: ConnectionStatus, error?: string, workspaceFull?: WorkspaceFull) => void;
  /** Set host info (on connect attempt) */
  setHost: (host: HostInfo | null) => void;
  /** Set authentication method */
  setAuthMethod: (method: AuthMethod) => void;
  /** Set authenticated user (on auth success) */
  setUser: (user: AuthenticatedUser | null) => void;
  /** Set JWT token (received from server) */
  setToken: (token: string | null, expiresAt?: number | null) => void;
  /** Increment reconnect attempts */
  incrementReconnectAttempts: () => void;
  /** Reset reconnect attempts (on successful connect) */
  resetReconnectAttempts: () => void;
  /** Set auto-reconnect flag */
  setAutoReconnect: (enabled: boolean) => void;
  /** Set the high-level reconnect phase (driven by the connection controller). */
  setReconnectPhase: (phase: ReconnectPhase) => void;
  /** Reset all connection state (on disconnect) */
  reset: () => void;
  /** Check if token is still valid */
  isTokenValid: () => boolean;
}

// ============ Initial State ============

const initialState: ConnectionState = {
  status: 'disconnected',
  host: null,
  authMethod: 'none',
  user: null,
  token: null,
  tokenExpiresAt: null,
  error: null,
  workspaceFull: null,
  refusedForRoomAt: null,
  reconnectAttempts: 0,
  lastConnectedAt: null,
  autoReconnect: true,
  reconnectPhase: 'online',
};

// ============ Store ============

/**
 * Connection store for managing WebSocket connection state.
 */
export const useConnectionStore = create<ConnectionState & ConnectionActions>()(
  (set, get) => ({
    ...initialState,

    setStatus: (status, error, workspaceFull) => {
      const updates: Partial<ConnectionState> = { status };

      if (error !== undefined) {
        updates.error = error;
      } else if (status !== 'error') {
        updates.error = null;
      }

      // Only the end of a try says whether there's room.
      if (status === 'authenticated' || status === 'error' || status === 'disconnected') {
        updates.workspaceFull = workspaceFull ?? null;
      }
      if (workspaceFull) updates.refusedForRoomAt = Date.now();
      else if (status === 'authenticated') updates.refusedForRoomAt = null;

      // Track last successful connection
      if (status === 'authenticated') {
        updates.lastConnectedAt = Date.now();
      }

      set(updates);
    },

    setHost: (host) => {
      set({ host });
    },

    setAuthMethod: (method) => {
      set({ authMethod: method });
    },

    setUser: (user) => {
      set({ user });
    },

    setToken: (token, expiresAt = null) => {
      const anotherWorkspace = workspaceIdFromRelayToken(token) !== workspaceIdFromRelayToken(get().token);
      set({ token, tokenExpiresAt: expiresAt, ...(anotherWorkspace && { refusedForRoomAt: null }) });
      // JP-390: setToken is the universal token sink (live WS auth + cold-boot
      // restore), so record the workspace here. It survives token loss as the
      // scope fallback so an expired-token boot still lists cached relay docs.
      if (token) rememberWorkspaceId(workspaceIdFromRelayToken(token));
    },

    incrementReconnectAttempts: () => {
      set((state) => ({ reconnectAttempts: state.reconnectAttempts + 1 }));
    },

    resetReconnectAttempts: () => {
      set({ reconnectAttempts: 0 });
    },

    setAutoReconnect: (enabled) => {
      set({ autoReconnect: enabled });
    },

    setReconnectPhase: (reconnectPhase) => {
      set({ reconnectPhase });
    },

    reset: () => {
      set(initialState);
    },

    isTokenValid: () => {
      const { token, tokenExpiresAt } = get();
      if (!token) return false;
      if (!tokenExpiresAt) return true; // No expiry means assume valid
      return Date.now() < tokenExpiresAt;
    },
  })
);

// ============ Selectors ============

/**
 * Check if currently connected and authenticated.
 */
export function useIsConnected(): boolean {
  return useConnectionStore((state) => state.status === 'authenticated');
}

/**
 * Whether we hold a usable relay session for REST calls: a VALID CACHED TOKEN,
 * not the live WS. Opening a local doc tears down the per-doc WS
 * (ensureCollabSession → leaveDocument), which flips `isRelayLive` false even
 * though the token + REST provider survive (preserveAuth) — so REST-backed
 * affordances (transfers, version history) key off this, not connectivity.
 */
export function useRelaySessionUsable(): boolean {
  const token = useConnectionStore((s) => s.token);
  const tokenExpiresAt = useConnectionStore((s) => s.tokenExpiresAt);
  // A selector that reads the clock keeps its answer until the store changes,
  // and nothing changes when a token lapses: look again then (DSK-94).
  useRerenderAt(token === null ? null : tokenExpiresAt);
  return relaySessionUsableFrom({ token, tokenExpiresAt });
}

/** The longest wait a timer takes; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Render again once `at` (epoch ms) has passed, so a rule that reads the clock
 * is read again. A timer that fires before then (the longest a timer waits,
 * a clock set back) is set again; an `at` already past when the effect runs
 * (the render came just before it) renders once more. Nothing when it's null,
 * or not a number (an expiry the server didn't send): the rule reads such a
 * session as lapsed already, so there's no moment to wait for.
 */
export function useRerenderAt(at: number | null): void {
  const [tick, rerender] = useReducer((n: number) => n + 1, 0);
  const renderedPast = useRef<number | null>(null);
  useEffect(() => {
    // A timer for NaN fired at once and rendered again without end.
    if (at === null || Number.isNaN(at)) return;
    const wait = at - Date.now();
    if (wait < 0) {
      if (renderedPast.current !== at) {
        renderedPast.current = at;
        rerender();
      }
      return;
    }
    const timer = setTimeout(() => {
      if (Date.now() >= at) renderedPast.current = at;
      rerender();
    }, Math.min(wait + 1, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [at, tick]);
}

/** The rule itself, so the hook and the imperative reader cannot drift. */
function relaySessionUsableFrom(s: { token: string | null; tokenExpiresAt: number | null }): boolean {
  return s.token !== null && (s.tokenExpiresAt === null || Date.now() < s.tokenExpiresAt);
}

/**
 * Imperative form of [`useRelaySessionUsable`], for callers outside React —
 * a command's `canExecute` runs during a render but is not itself a hook.
 */
export function relaySessionUsable(): boolean {
  return relaySessionUsableFrom(useConnectionStore.getState());
}

/** How long a refusal counts once nothing asks again. A document that's open asks every half minute. */
const FULL_LATELY_MS = 120_000;

/** The rule itself, for the hook and the imperative reader. */
function workspaceFullLatelyFrom(s: Pick<ConnectionState, 'workspaceFull' | 'refusedForRoomAt'>): boolean {
  return s.workspaceFull !== null || (s.refusedForRoomAt !== null && Date.now() < s.refusedForRoomAt + FULL_LATELY_MS);
}

/**
 * Whether the workspace had no room a moment ago: what's made in it or moved to
 * it now would have no live connection, and couldn't be edited until it has one.
 */
export function useWorkspaceFullLately(): boolean {
  const workspaceFull = useConnectionStore((s) => s.workspaceFull);
  const refusedForRoomAt = useConnectionStore((s) => s.refusedForRoomAt);
  useRerenderAt(refusedForRoomAt === null ? null : refusedForRoomAt + FULL_LATELY_MS);
  return workspaceFullLatelyFrom({ workspaceFull, refusedForRoomAt });
}

/** Imperative form of {@link useWorkspaceFullLately}, for callers outside React. */
export function workspaceFullLately(): boolean {
  return workspaceFullLatelyFrom(useConnectionStore.getState());
}

/**
 * Check if currently in a connecting/authenticating state.
 */
export function useIsConnecting(): boolean {
  return useConnectionStore((state) =>
    state.status === 'connecting' || state.status === 'authenticating'
  );
}

/**
 * Get connection error if any.
 */
export function useConnectionError(): string | null {
  return useConnectionStore((state) =>
    state.status === 'error' ? state.error : null
  );
}

/**
 * Get current host info.
 */
export function useCurrentHost(): HostInfo | null {
  return useConnectionStore((state) => state.host);
}

/**
 * Get authenticated user.
 */
export function useAuthenticatedUser(): AuthenticatedUser | null {
  return useConnectionStore((state) => state.user);
}

/**
 * True when the renderer has an authenticated relay session. Replaces
 * the legacy `serverMode === 'client'` / `isRelayMode()` checks from
 * the deleted `useRelayStore`.
 */
export function useIsRelayAuthenticated(): boolean {
  return useConnectionStore((state) => state.status === 'authenticated');
}

/** Imperative variant for non-React callers. */
export function isRelayAuthenticated(): boolean {
  return useConnectionStore.getState().status === 'authenticated';
}

// ============ Notification Integration ============

/** Token refresh buffer - refresh 5 minutes before expiry */
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/** Token warning threshold - warn 10 minutes before expiry */
const TOKEN_WARNING_THRESHOLD_MS = 10 * 60 * 1000;

/** Minimum time between token checks */
const TOKEN_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * Intentional session-transition toast mute (JP-190).
 *
 * The relay WS is **per-document**, so an intentional leave / doc-switch /
 * sign-in tears the socket down and brings a new one up. Without this, that
 * churn fires the generic "Disconnected from server" / "Reconnected to server"
 * toasts as if the network had dropped — which is what made leaving a doc look
 * like a disconnect. The collaboration session lifecycle calls
 * `muteConnectionToasts()` around those intentional transitions; an *unexpected*
 * drop (the provider's own auto-reconnect via `handleClose`/`scheduleReconnect`)
 * never calls it, so genuine connection-loss toasts still fire. Time-bounded so
 * a real drop shortly after a transition is never permanently swallowed.
 */
let connectionToastMuteUntil = 0;

/** Suppress the connection up/down toasts for `ms` (an intentional transition). */
export function muteConnectionToasts(ms = 8000): void {
  connectionToastMuteUntil = Date.now() + ms;
}

/**
 * Token expiration monitoring state.
 */
interface TokenMonitorState {
  checkInterval: ReturnType<typeof setInterval> | null;
  warningShown: boolean;
  onTokenExpiring: (() => void) | undefined;
  onTokenExpired: (() => void) | undefined;
}

const tokenMonitorState: TokenMonitorState = {
  checkInterval: null,
  warningShown: false,
  onTokenExpiring: undefined,
  onTokenExpired: undefined,
};

/**
 * Get time until token expires in milliseconds.
 * Returns null if no expiration is set.
 */
export function getTokenTimeRemaining(): number | null {
  const { tokenExpiresAt } = useConnectionStore.getState();
  if (!tokenExpiresAt) return null;
  return tokenExpiresAt - Date.now();
}

/**
 * Check if token needs refresh (within buffer period).
 */
export function tokenNeedsRefresh(): boolean {
  const remaining = getTokenTimeRemaining();
  if (remaining === null) return false;
  return remaining > 0 && remaining <= TOKEN_REFRESH_BUFFER_MS;
}

/**
 * Check if token is about to expire (within warning period).
 */
export function tokenIsExpiringSoon(): boolean {
  const remaining = getTokenTimeRemaining();
  if (remaining === null) return false;
  return remaining > 0 && remaining <= TOKEN_WARNING_THRESHOLD_MS;
}

/**
 * Start monitoring token expiration.
 * Calls callbacks when token is about to expire or has expired.
 */
export function startTokenExpirationMonitor(options: {
  onTokenExpiring?: () => void;
  onTokenExpired?: () => void;
  /**
   * Whether the monitor should act now. Defaults to a live socket session
   * (`status === 'authenticated'`). A REST-only session passes its own test
   * (DSK-289): its socket status is always "disconnected".
   */
  isActive?: () => boolean;
}): void {
  stopTokenExpirationMonitor();
  const isActive = options.isActive ?? (() => useConnectionStore.getState().status === 'authenticated');

  tokenMonitorState.onTokenExpiring = options.onTokenExpiring;
  tokenMonitorState.onTokenExpired = options.onTokenExpired;
  tokenMonitorState.warningShown = false;

  const checkToken = (): void => {
    const { token, tokenExpiresAt } = useConnectionStore.getState();

    // Only check while the session is live, with a token that has an expiry
    if (!isActive() || !token || !tokenExpiresAt) return;

    const remaining = tokenExpiresAt - Date.now();

    if (remaining <= 0) {
      // Token has expired
      tokenMonitorState.onTokenExpired?.();
      tokenMonitorState.warningShown = false;
    } else if (remaining <= TOKEN_REFRESH_BUFFER_MS) {
      // Token needs refresh - trigger callback
      if (!tokenMonitorState.warningShown) {
        tokenMonitorState.onTokenExpiring?.();
        tokenMonitorState.warningShown = true;
      }
    } else if (remaining > TOKEN_WARNING_THRESHOLD_MS) {
      // Token is healthy - reset warning state
      tokenMonitorState.warningShown = false;
    }
  };

  // Check immediately
  checkToken();

  // Set up periodic check
  tokenMonitorState.checkInterval = setInterval(checkToken, TOKEN_CHECK_INTERVAL_MS);
}

/**
 * Stop monitoring token expiration.
 */
export function stopTokenExpirationMonitor(): void {
  if (tokenMonitorState.checkInterval) {
    clearInterval(tokenMonitorState.checkInterval);
    tokenMonitorState.checkInterval = null;
  }
  tokenMonitorState.warningShown = false;
  tokenMonitorState.onTokenExpiring = undefined;
  tokenMonitorState.onTokenExpired = undefined;
}

// ============ Connection controller (reconnect phase + single toast) ============

/** Lazy notification API — avoids a static circular import with notificationStore. */
type ConnectionNotifApi = {
  notify: (o: NotificationOptions) => string;
  update: (id: string, changes: Partial<Pick<Notification, 'message' | 'severity'>>) => void;
  dismiss: (id: string) => void;
  error: (message: string, options?: { category?: 'transient' | 'permanent' }) => void;
};
let connectionNotif: ConnectionNotifApi | null = null;

/** Id of the live "reconnecting…" toast, reused across a whole drop→retry cycle. */
let reconnectToastId: string | null = null;
/** Id of the live pre-auth (first-connect) error toast, coalesced across flips. */
let signInErrorToastId: string | null = null;
/** True once we've authenticated at least once (a first-connect failure isn't an "outage"). */
let everAuthenticated = false;
/** Latched when reconnect is terminal (gave up / cancelled) until a fresh connect or manual retry. */
let reconnectTerminal = false;

/** ms a resolved "Reconnected" toast lingers before auto-dismissing. */
const RECONNECTED_TOAST_MS = 3000;

function dismissReconnectToast(): void {
  if (reconnectToastId) connectionNotif?.dismiss(reconnectToastId);
  reconnectToastId = null;
}

function dismissSignInErrorToast(): void {
  if (signInErrorToastId) connectionNotif?.dismiss(signInErrorToastId);
  signInErrorToastId = null;
}

/**
 * The user cancelled reconnecting (Cancel on the toast). Stop showing the toast
 * and go `offline` so the banner takes over. Latched until a successful reconnect
 * or an explicit manual retry (`clearReconnectTerminal`).
 */
export function markReconnectCancelled(): void {
  reconnectTerminal = true;
  dismissReconnectToast();
  useConnectionStore.getState().setReconnectPhase('offline');
}

/** A manual reconnect was requested — un-latch so the reconnecting UI can show again. */
export function clearReconnectTerminal(): void {
  reconnectTerminal = false;
}

/** Test-only: reset the module-level controller latches. */
export function __resetConnectionControllerForTests(): void {
  reconnectToastId = null;
  signInErrorToastId = null;
  everAuthenticated = false;
  reconnectTerminal = false;
  connectionToastMuteUntil = 0;
}

/**
 * Set up connection-status notifications + the high-level reconnect phase. Call
 * once at app startup.
 *
 * An UNEXPECTED drop after we've authenticated shows ONE persistent
 * "reconnecting…" toast that updates in place (no per-status-flip spam) with a
 * Cancel action; a successful reconnect resolves it to a brief "Reconnected"; a
 * terminal give-up (max attempts) or the user cancelling flips the phase to
 * `offline` (the banner takes over) and dismisses the toast. Intentional
 * transitions (leave / switch / sign-in) are muted via `muteConnectionToasts`,
 * so they never enter the reconnecting phase.
 */
export function initConnectionNotifications(): () => void {
  // Dynamic import to avoid a circular dependency with notificationStore.
  import('./notificationStore').then((module) => {
    const store = module.useNotificationStore.getState();
    connectionNotif = {
      notify: (o) => store.notify(o),
      update: (id, changes) => store.update(id, changes),
      dismiss: (id) => store.dismiss(id),
      error: (msg, opts) => store.error(msg, opts),
    };
  });

  let previousStatus: ConnectionStatus = 'disconnected';

  return useConnectionStore.subscribe((state) => {
    const { status, error, reconnectAttempts } = state;
    if (status === previousStatus) return;
    previousStatus = status;

    const { setReconnectPhase } = useConnectionStore.getState();

    // No room in the workspace isn't an outage: the banner says so, and the
    // provider keeps trying. Any toast about a lost connection is out of date.
    if (state.workspaceFull) {
      dismissReconnectToast();
      dismissSignInErrorToast();
      reconnectTerminal = false;
      setReconnectPhase('online');
      return;
    }

    const muted = Date.now() < connectionToastMuteUntil;
    const gaveUp = status === 'error' && !!error && /max reconnect/i.test(error);

    // Reconnected (or first successful connect): resolve any live toast.
    if (status === 'authenticated') {
      if (reconnectToastId) {
        const id = reconnectToastId;
        reconnectToastId = null;
        connectionNotif?.update(id, { message: 'Reconnected', severity: 'success' });
        setTimeout(() => connectionNotif?.dismiss(id), RECONNECTED_TOAST_MS);
      }
      // Clear any first-connect error toast — we're authenticated now.
      dismissSignInErrorToast();
      reconnectTerminal = false;
      everAuthenticated = true;
      if (muted) connectionToastMuteUntil = 0;
      setReconnectPhase('online');
      return;
    }

    // Before the first successful auth: surface errors, but as ONE dismissible
    // toast — not a `permanent` toast per error flip (the scary 3-toast pile-up
    // on a flappy first connect / dev StrictMode connect→close). No reconnect
    // phase/banner (a first-connect failure isn't an outage).
    if (!everAuthenticated) {
      // Intentional-transition churn (sign-in connect→auth round trip) — stay quiet.
      if (muted) return;
      if (status === 'error' && error) {
        if (signInErrorToastId) {
          connectionNotif?.update(signInErrorToastId, { message: error });
        } else {
          signInErrorToastId =
            connectionNotif?.notify({
              message: error,
              severity: 'error',
              category: 'transient',
              duration: 0,
            }) ?? null;
        }
      }
      return;
    }

    // Terminal: gave up (max attempts) or the user cancelled. The banner owns it.
    if (reconnectTerminal || gaveUp) {
      reconnectTerminal = true;
      dismissReconnectToast();
      setReconnectPhase('offline');
      if (status === 'error' && error) connectionNotif?.error(error, { category: 'permanent' });
      return;
    }

    // Intentional-transition churn — stay quiet (don't enter the reconnecting UI).
    if (muted) return;

    // Transient drop: the provider is auto-retrying. Show/keep ONE updatable toast.
    if (status === 'disconnected' || status === 'connecting' || status === 'error') {
      const message =
        reconnectAttempts > 0
          ? `Workspace connection lost — reconnecting… (attempt ${reconnectAttempts})`
          : 'Workspace connection lost — reconnecting…';
      if (reconnectToastId) {
        connectionNotif?.update(reconnectToastId, { message });
      } else {
        reconnectToastId =
          connectionNotif?.notify({
            message,
            severity: 'warning',
            category: 'transient',
            duration: 0,
            actionLabel: 'Cancel',
            onAction: () => {
              void import('../collaboration/collaborationStore').then((m) =>
                m.useCollaborationStore.getState().cancelReconnect(),
              );
            },
          }) ?? null;
      }
      setReconnectPhase('reconnecting');
    }
  });
}

export default useConnectionStore;
