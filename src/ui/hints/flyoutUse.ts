/**
 * Fly-outs opened by hand this session (DSK-40), per layout: a rail clicked
 * (not hovered), or the panel resized. The second time for the same panel in
 * the same layout, the pin suggestion shows: "Pin Properties to your
 * Technician layout?". Dismissed, it never asks again for that panel.
 */
import { createContext, useContext } from 'react';
import type { LayoutMode, PanelId } from '../layout/types';
import { isFlyoutLayout } from '../layout/modes';
import { useHintStore, type HintId } from '../../store/hintStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

/** Hand-opened or resized this often in a session, a fly-out gets the suggestion. */
export const FLYOUT_USES_BEFORE_PIN = 2;

/** The pin suggestion's hint id, per panel: dismissing it is for that panel. */
export const pinHintId = (panel: PanelId): HintId => `flyout-pin:${panel}`;

const uses = new Map<string, number>();

/** The fly-out the pin suggestion showing is about. */
export interface PinTarget {
  mode: LayoutMode;
  panel: PanelId;
  label: string;
}
let pinTarget: PinTarget | null = null;

/**
 * A fly-out opened by hand or resized: count it, and suggest pinning the second
 * time. Only Designer and Technician have fly-outs to pin: elsewhere a panel
 * docks, or (Properties in Relaxed) follows the selection and never docks, so
 * an offer there would pin nothing (DSK-301).
 */
export function noteFlyoutUse(mode: LayoutMode, panel: PanelId, label: string): void {
  if (!isFlyoutLayout(mode)) return;
  const key = `${mode}:${panel}`;
  const count = (uses.get(key) ?? 0) + 1;
  uses.set(key, count);
  if (count < FLYOUT_USES_BEFORE_PIN) return;
  const id = pinHintId(panel);
  // Showing already, it keeps to the layout it names: its words never change under you.
  if (useHintStore.getState().current === id) return;
  // The store decides (one at a time, never once dismissed, none when off).
  useHintStore.getState().showHint(id);
  if (useHintStore.getState().current === id) pinTarget = { mode, panel, label };
}

/** The fly-out the pin suggestion showing is about, if any. */
export function currentPinTarget(): PinTarget | null {
  return pinTarget;
}

/** Pin `panel` open in `mode`. Already pinned, it stays so. */
export function pinFlyout(mode: LayoutMode, panel: PanelId): void {
  const prefs = useUIPreferencesStore.getState();
  const pinned = prefs.layout.modeOverrides[mode][panel]?.pinned ?? false;
  if (!pinned) prefs.togglePinFor(mode, panel);
}

/** For tests: forget this session's counts. */
export function resetFlyoutUses(): void {
  uses.clear();
  pinTarget = null;
}

/** What a fly-out's contents call when they're resized by hand (the Properties panel's handle). */
export const FlyoutUseContext = createContext<(() => void) | null>(null);

/** The fly-out's "used by hand" note, inside one; null elsewhere. */
export function useNoteFlyoutUse(): (() => void) | null {
  return useContext(FlyoutUseContext);
}
