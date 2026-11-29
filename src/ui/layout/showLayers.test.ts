/**
 * "Show layers" (DSK-26): Layers on in this layout, its tab picked, the canvas
 * on screen in Relaxed, and a request to open it once a panel just turned on
 * has mounted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showLayers } from './showLayers';
import { resolvePanelState } from './modes';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { useSessionStore } from '../../store/sessionStore';
import { getPaletteCommands } from '../../engine/CommandRegistry';

const layers = () => {
  const { layout } = useUIPreferencesStore.getState();
  const mode = layout.defaultMode;
  return resolvePanelState(mode, 'layers', layout.modeOverrides[mode].layers);
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  useSessionStore.getState().reset();
  useSessionStore.setState({ sidePanelRequest: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('showLayers', () => {
  it('turns Layers on, picks its tab, and asks for it after the panel has mounted', () => {
    useUIPreferencesStore.getState().setDefaultLayout('designer');
    useUIPreferencesStore.getState().setPanelVisibleFor('designer', 'layers', false);
    showLayers();
    expect(layers().visible).toBe(true);
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
    // Not yet: a panel mounting now would take it for old news.
    expect(useSessionStore.getState().sidePanelRequest).toBeNull();
    vi.runOnlyPendingTimers();
    expect(useSessionStore.getState().sidePanelRequest?.tab).toBe('layers');
    // Delivered, then gone: a panel listening later mustn't take it for new.
    vi.runOnlyPendingTimers();
    expect(useSessionStore.getState().sidePanelRequest).toBeNull();
  });

  it('asks again each time', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    showLayers();
    vi.runOnlyPendingTimers();
    const first = useSessionStore.getState().sidePanelRequest!.seq;
    vi.runAllTimers();
    // Numbers aren't reused once a request is cleared.
    showLayers();
    vi.runOnlyPendingTimers();
    expect(useSessionStore.getState().sidePanelRequest!.seq).toBeGreaterThan(first);
  });

  it('brings the canvas on screen in Relaxed, where the floating panel lives in it', () => {
    useSessionStore.getState().setRelaxedFocus('write');
    showLayers();
    expect(layers().visible).toBe(true);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
  });

  it('leaves Relaxed’s focus alone when the canvas already shows', () => {
    useSessionStore.getState().setRelaxedFocus('diagram');
    showLayers();
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
  });

  it('is the palette’s "Show layers"', () => {
    const command = getPaletteCommands().find((c) => c.id === 'view.layers');
    expect(command?.label).toBe('Show layers');
    useUIPreferencesStore.getState().setDefaultLayout('designer');
    useUIPreferencesStore.getState().setPanelVisibleFor('designer', 'layers', false);
    command!.execute();
    expect(layers().visible).toBe(true);
  });
});
