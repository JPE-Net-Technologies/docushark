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
let inFlight: Promise<RefreshOutcome> | null = null;
let sessionEpoch = 0;

/**
 * Mark a sign-in or a workspace switch as under way, before it saves its new
 * session (DSK-320). It saves before it sets the new token (the title bar
 * reads the saved workspace name when the token changes), so a renewal of the
 * previous session answering in between would otherwise still see the old
 * token: with this it is neither saved nor adopted.
 */
export function beginSessionChange(): void {
  sessionEpoch += 1;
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
  if (inFlight) return inFlight;
  if (!refresher) return Promise.resolve('failed');

  const run = refresher;
  const { token } = useConnectionStore.getState();
  const epoch = sessionEpoch;
  inFlight = (async (): Promise<RefreshOutcome> => {
    try {
      const result = await run();
      if (!result) return 'failed';
      // Signed out, in, or over to another workspace meanwhile: it's for a
      // session that is no more (DSK-320).
      if (useConnectionStore.getState().token !== token || sessionEpoch !== epoch) return 'superseded';
      useConnectionStore.getState().setToken(result.token, result.expiresAt);
      return 'renewed';
    } catch {
      return 'failed';
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Test-only: clear the registered refresher and any in-flight attempt. */
export function __resetForTests(): void {
  refresher = null;
  inFlight = null;
}
