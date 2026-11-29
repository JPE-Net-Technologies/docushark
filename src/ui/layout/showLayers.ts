/**
 * "Show layers" (DSK-26), from the command palette: Layers turned on in this
 * layout if it's off, its tab picked, and whatever holds it opened. The
 * floating panel lives in the canvas, so in Relaxed the canvas comes on screen
 * first.
 */

import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { showCanvas } from '../pages/openPage';
import { resolvePanelState } from './modes';

export function showLayers(): void {
  const prefs = useUIPreferencesStore.getState();
  const mode = prefs.layout.defaultMode;
  const layers = resolvePanelState(mode, 'layers', prefs.layout.modeOverrides[mode]?.layers);
  if (!layers.visible) prefs.setPanelVisibleFor(mode, 'layers', true);
  prefs.setSidePanelTab('layers');
  showCanvas();
  // Asked once the render that mounts a panel just turned on has run: a panel
  // takes a request it finds on mounting for old news.
  setTimeout(() => useSessionStore.getState().requestSidePanel('layers'), 0);
}
