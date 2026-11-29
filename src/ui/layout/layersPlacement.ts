/**
 * Where the Layers panel shows (DSK-26), from one rule that App, Settings →
 * Layout, the layout previews and the "Show layers" command all read.
 *
 * - **tab:** Properties shows as a side panel (docked, or a flyout in Designer
 *   and Technician) on the same side, so Layers is a tab beside it, with the
 *   panel's full height.
 * - **panel:** Layers is on, but Properties is hidden or on the other side, so
 *   Layers gets a side panel of its own, framed as the Pages sidebar is.
 * - **overlay:** Relaxed and the phone shell keep the floating panel inside the
 *   canvas. In Relaxed it hides with the canvas (Write focus) and leaves the
 *   text its width; the phone shell has no side panels.
 * - **none:** Layers is off.
 */

import { propertiesDockedVisible } from './modes';
import type { LayoutMode, PanelState } from './types';

export type LayersPlacement = 'tab' | 'panel' | 'overlay' | 'none';

export interface LayersPlacementInputs {
  mode: LayoutMode;
  /** Properties' effective state in this layout (`resolvePanelState`). */
  properties: PanelState;
  /** Layers' effective state in this layout. */
  layers: PanelState;
  /** The experimental phone shell, which has no side panels. */
  mobileActive: boolean;
}

export function layersPlacement({ mode, properties, layers, mobileActive }: LayersPlacementInputs): LayersPlacement {
  if (!layers.visible) return 'none';
  if (mode === 'relaxed' || mobileActive) return 'overlay';
  if (propertiesDockedVisible(mode, properties) && properties.dock === layers.dock) return 'tab';
  return 'panel';
}
