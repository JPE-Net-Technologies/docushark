/**
 * useMobileAdaptation — the single seam gating the experimental mobile chrome
 * (JP-332). Builds on `useBreakpoint` (touch + viewport band) and two persisted
 * flags on `uiPreferencesStore` (`mobilePreviewAccepted`, `forceDesktopSite`).
 *
 * Two derived booleans, deliberately distinct:
 *
 * - `isMobile`     — a touch device at a `narrow` viewport. The gate uses this
 *                    to decide whether to *prompt*: real phones, not a narrowed
 *                    desktop window (desktop has no coarse pointer).
 * - `mobileActive` — render the mobile chrome *now*: accepted, not opted out, on
 *                    a touch device with a phone-sized screen. Slices 2–5
 *                    consume only this. It's keyed on the *screen*, which a
 *                    turn doesn't change, not the window (DSK-264): a phone
 *                    keeps the phone's shell either way up, and a tablet the
 *                    computer's (sized for a finger), instead of swapping the
 *                    whole interface as its width crosses a band.
 *
 * The predicate is a pure function (`shouldAdaptToMobile`) so it is unit-tested
 * without React, alongside `useBreakpoint.test.ts` / `modes.test.ts`.
 */

import { readBreakpointState, useBreakpoint, type BreakpointState } from './useBreakpoint';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

export interface MobileAdaptation {
  /** Touch device at a narrow viewport — the prompt trigger. */
  isMobile: boolean;
  /** Render the mobile chrome now (gated by acceptance + opt-out). */
  mobileActive: boolean;
  /** The user accepted the experimental mobile preview. */
  accepted: boolean;
  /** The user opted out — force the desktop layout on touch. */
  forceDesktop: boolean;
}

/** Below this shorter screen side (CSS px), a screen is a phone's: phones are about 360–440, tablets 744 and up. */
export const PHONE_SCREEN_PX = 600;

/**
 * A phone-sized screen (DSK-264), whichever way up. Where the screen's size
 * is unknown, falls back to the window: anything short of `wide`.
 */
export function isPhoneSized(bp: BreakpointState): boolean {
  return bp.screenShortSide > 0 ? bp.screenShortSide < PHONE_SCREEN_PX : bp.band !== 'wide';
}

/**
 * A touch phone (the prompt trigger). Pure. Where the screen's size is
 * unknown, a narrow window, as before.
 */
export function isMobileViewport(bp: BreakpointState): boolean {
  if (!bp.isTouch) return false;
  return bp.screenShortSide > 0 ? bp.screenShortSide < PHONE_SCREEN_PX : bp.band === 'narrow';
}

/**
 * Should the mobile chrome render? Accepted + not opted out, on a touch device
 * with a phone-sized screen. A turn doesn't change it, so the shell never
 * swaps mid-session (DSK-264). Pure.
 */
export function shouldAdaptToMobile(
  bp: BreakpointState,
  accepted: boolean,
  forceDesktop: boolean,
): boolean {
  return accepted && !forceDesktop && bp.isTouch && isPhoneSized(bp);
}

/**
 * `mobileActive`, read once instead of subscribed to: for a decision taken at
 * one moment rather than on every render. A menu choosing how to open
 * (DSK-196) asks this as it opens, so a list of a hundred cards doesn't keep a
 * hundred resize subscriptions for menus that are almost all closed.
 */
export function readMobileActive(): boolean {
  const { mobilePreviewAccepted, forceDesktopSite } = useUIPreferencesStore.getState();
  return shouldAdaptToMobile(readBreakpointState(), mobilePreviewAccepted, forceDesktopSite);
}

/** Reactive mobile-adaptation state — the single seam every mobile slice reads. */
export function useMobileAdaptation(): MobileAdaptation {
  const bp = useBreakpoint();
  const accepted = useUIPreferencesStore((s) => s.mobilePreviewAccepted);
  const forceDesktop = useUIPreferencesStore((s) => s.forceDesktopSite);
  return {
    isMobile: isMobileViewport(bp),
    mobileActive: shouldAdaptToMobile(bp, accepted, forceDesktop),
    accepted,
    forceDesktop,
  };
}
