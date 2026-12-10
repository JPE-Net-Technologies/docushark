/**
 * Token refresh seam (JP-100).
 *
 * The relay app token is a short-lived (1 h) RS256 JWT with **no refresh
 * token** — a "refresh" means presenting the current, still-valid token to the
 * cloud's sliding-renewal endpoint, which re-derives the claims server-side
 * (JP-420, `cloudTokenRefresher.ts` — registered at app startup). With no
 * refresher registered, `attemptTokenRefresh()` resolves `false` and callers
 * fall back to dropping the session + prompting re-auth.
 */

import { useConnectionStore } from '../store/connectionStore';

/** A fresh relay app token + its absolute expiry (Unix ms), or unknown expiry. */
export interface RefreshedToken {
  token: string;
  expiresAt: number | null;
}

/**
 * Pluggable strategy that silently obtains a fresh relay app token. Returns the
 * new token, or `null` when it can't refresh (no live session, network error).
 */
export type TokenRefresher = () => Promise<RefreshedToken | null>;

/**
 * How a renewal attempt ended: the renewal was committed; it was overtaken by
 * a sign-out, sign-in or switch in this tab, which has dealt with the session
 * itself (so callers do nothing, and say nothing); or it failed.
 */
export type RefreshOutcome = 'renewed' | 'superseded' | 'failed';

let refresher: TokenRefresher | null = null;
/** The renewal under way, with the token and session change it started from. */
let inFlight: { promise: Promise<RefreshOutcome>; token: string | null; epoch: number } | null = null;
let sessionEpoch = 0;
/** Session changes begun and not yet ended (see `beginSessionChange`). */
const openChanges = new Set<symbol>();

/**
 * Mark a sign-in or a workspace switch as under way, before it saves its new
 * session (DSK-320), and return the function that marks it done: call that in
 * a `finally` once the new token is set. The change saves before it sets the
 * token (the title bar reads the saved workspace name when the token changes),
 * so a renewal of the previous session would otherwise still see the old
 * token in between. Instead, a renewal that was out when the change began is
 * neither saved nor adopted, and none starts until the change is done.
 */
export function beginSessionChange(): () => void {
  sessionEpoch += 1;
  const change = Symbol('session change');
  openChanges.add(change);
  return () => {
    openChanges.delete(change);
  };
}

/** Which session change this tab is on (see `beginSessionChange`). */
export function sessionEpochNow(): number {
  return sessionEpoch;
}

/** Register (or clear, with `null`) the silent-refresh strategy. */
export function registerTokenRefresher(fn: TokenRefresher | null): void {
  refresher = fn;
}

/**
 * Attempt a single-flight token refresh. Concurrent callers (e.g. a 401 and the
 * expiry timer firing together) share one in-flight attempt. On success the new
 * token is committed to `connectionStore` and `true` is returned. A renewal
 * overtaken by a sign-out, sign-in or switch in this tab is not committed, and
 * also returns `true`: that change has dealt with the session, so callers do
 * nothing (no "Session expired"). With no refresher registered, or on
 * failure, returns `false` and leaves state untouched.
 */
export function attemptTokenRefresh(): Promise<boolean> {
  return attemptTokenRefreshOutcome().then((outcome) => outcome !== 'failed');
}

/** `attemptTokenRefresh`, saying how it ended. Shares its single flight. */
export function attemptTokenRefreshOutcome(): Promise<RefreshOutcome> {
  const { token } = useConnectionStore.getState();
  const epoch = sessionEpoch;
  // Join the renewal under way only if it is for this session: one the
  // previous session started would come back overtaken (DSK-320).
  if (inFlight && inFlight.token === token && inFlight.epoch === epoch) return inFlight.promise;
  if (!refresher) return Promise.resolve('failed');
  // A sign-in or a switch is under way and brings its own token: there's
  // nothing of this session's to renew (DSK-320).
  if (openChanges.size > 0) return Promise.resolve('superseded');

  const run = refresher;
  const attempt = { token, epoch, promise: null as unknown as Promise<RefreshOutcome> };
  attempt.promise = (async (): Promise<RefreshOutcome> => {
    try {
      let result: RefreshedToken | null;
      try {
        result = await run();
      } catch {
        result = null;
      }
      // Signed out, in, or over to another workspace meanwhile: whatever came
      // back, a failure included, is for a session this tab has left, and the
      // change deals with the session itself (DSK-320).
      if (useConnectionStore.getState().token !== token || sessionEpoch !== epoch) return 'superseded';
      if (!result) return 'failed';
      useConnectionStore.getState().setToken(result.token, result.expiresAt);
      return 'renewed';
    } catch {
      return 'failed';
    }
  })();
  inFlight = attempt;
  // Cleared once settled, unless a later session's renewal has taken its place.
  void attempt.promise.finally(() => {
    if (inFlight === attempt) inFlight = null;
  });
  return attempt.promise;
}

/** Test-only: clear the registered refresher and any in-flight attempt. */
export function __resetForTests(): void {
  refresher = null;
  inFlight = null;
  openChanges.clear();
}
