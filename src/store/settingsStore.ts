/**
 * Settings store for application-wide settings.
 *
 * Stores user preferences for default behaviors, display options, etc.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { ConnectorType, ERDCardinality } from '../shapes/Shape';

/**
 * Connector routing mode options.
 */
export type ConnectorRoutingMode = 'straight' | 'orthogonal';

/**
 * The style applied to the next connector drawn with the connector tool. This
 * is **last-used memory**, not a configured setting — the toolbar connector
 * dropdown (and drawing) update it, and new connectors inherit it. There is no
 * settings-panel knob for it (the old "Default Connector Type" select was
 * dropped in favour of this).
 */
export interface ConnectorDrawStyle {
  /** Routing: straight or orthogonal (right-angle). */
  routingMode: ConnectorRoutingMode;
  /** Semantic marker style: plain arrows, ERD crow's-foot, or UML class. */
  connectorType: ConnectorType;
  /** Start-endpoint cardinality (ERD presets); 'none' otherwise. */
  startCardinality: ERDCardinality;
  /** End-endpoint cardinality (ERD presets); 'none' otherwise. */
  endCardinality: ERDCardinality;
}

export const DEFAULT_CONNECTOR_STYLE: ConnectorDrawStyle = {
  routingMode: 'straight',
  connectorType: 'default',
  startCardinality: 'none',
  endCardinality: 'none',
};

/**
 * How long a touch press waits for a second finger by default (DSK-304): long
 * enough that two fingers put down together count as two, short enough that a
 * tap or a drag doesn't feel it (neither waits it out: a lift or a move ends it).
 */
export const DEFAULT_TWO_FINGER_WAIT_MS = 120;

/** The longest wait: under the long press (500 ms), so the menu still opens after it. */
export const MAX_TWO_FINGER_WAIT_MS = 400;

/**
 * Settings state.
 */
export interface SettingsState {
  /** Last-used connector style applied to newly drawn connectors. */
  lastConnector: ConnectorDrawStyle;
  /** Default style profile ID to apply to new shapes (null = none) */
  defaultStyleProfileId: string | null;
  /** Show static/read-only properties in PropertyPanel */
  showStaticProperties: boolean;
  /** Hide default (built-in) style profiles in the profile list */
  hideDefaultStyleProfiles: boolean;
  /** Include icon style when saving to style profiles */
  saveIconStyleToProfile: boolean;
  /** Include label style when saving to style profiles */
  saveLabelStyleToProfile: boolean;
  /** Show minimap for canvas navigation */
  showMinimap: boolean;
  /** Selecting a shape shows the bar beside it; More opens Properties (DSK-225). */
  showSelectionBar: boolean;
  /** Auto-focus camera on shape when clicking layer item */
  layerClickFocusShape: boolean;
  /** Grid opacity (0-100, percentage) */
  gridOpacity: number;
  /**
   * Mark what an agent added or changed, on the canvas and in writing, until
   * it's seen or fades (DSK-14). On by default.
   */
  showAgentHighlights: boolean;
  /** Animation duration for camera transitions in ms (0 = instant) */
  animationDuration: number;
  /**
   * On a touch screen, how long a press waits for a second finger before it
   * selects or drags, in ms (DSK-304): two fingers pan and pinch instead. 0
   * doesn't wait.
   */
  twoFingerWaitMs: number;
}

/**
 * Settings actions.
 */
export interface SettingsActions {
  /** Patch the last-used connector style (merges into the current style). */
  setLastConnector: (patch: Partial<ConnectorDrawStyle>) => void;
  /** Set default style profile ID */
  setDefaultStyleProfileId: (profileId: string | null) => void;
  /** Toggle showing static properties */
  toggleShowStaticProperties: () => void;
  /** Set showing static properties */
  setShowStaticProperties: (show: boolean) => void;
  /** Toggle hiding default style profiles */
  toggleHideDefaultStyleProfiles: () => void;
  /** Set hiding default style profiles */
  setHideDefaultStyleProfiles: (hide: boolean) => void;
  /** Toggle saving icon style to profiles */
  toggleSaveIconStyleToProfile: () => void;
  /** Set saving icon style to profiles */
  setSaveIconStyleToProfile: (save: boolean) => void;
  /** Toggle saving label style to profiles */
  toggleSaveLabelStyleToProfile: () => void;
  /** Set saving label style to profiles */
  setSaveLabelStyleToProfile: (save: boolean) => void;
  /** Toggle minimap visibility */
  toggleShowMinimap: () => void;
  /** Set minimap visibility */
  setShowMinimap: (show: boolean) => void;
  setShowSelectionBar: (show: boolean) => void;
  /** Toggle layer click focus shape */
  toggleLayerClickFocusShape: () => void;
  /** Set layer click focus shape */
  setLayerClickFocusShape: (focus: boolean) => void;
  /** Set grid opacity */
  setGridOpacity: (opacity: number) => void;
  /** Turn the marks on what an agent changed on or off (DSK-14). */
  setShowAgentHighlights: (show: boolean) => void;
  /** Set animation duration for camera transitions */
  setAnimationDuration: (duration: number) => void;
  /** Set how long a touch waits for a second finger (clamped to 0–400 ms). */
  setTwoFingerWait: (ms: number) => void;
  /** Reset all settings to defaults */
  resetSettings: () => void;
}

/**
 * Initial state with default values.
 */
/**
 * Persist migration.
 * - v0→v1 flipped the default new-connector routing from 'orthogonal' to
 *   'straight' (the stale v0 default), without clobbering a deliberate v1 choice.
 * - v1→v2 replaced the routing-only `defaultConnectorType` field with the richer
 *   `lastConnector` style (routing + semantic type + ERD cardinality). The old
 *   routing folds into `lastConnector.routingMode`.
 */
export function migrateSettings(
  persisted: unknown,
  version: number
): Partial<SettingsState> {
  const state = (persisted ?? {}) as Record<string, unknown>;
  if (version < 2) {
    const legacyRouting = state['defaultConnectorType'];
    // v0's stale 'orthogonal' default flips to 'straight'; a deliberate
    // 'orthogonal' stored at v1 is preserved.
    const routingMode: ConnectorRoutingMode =
      legacyRouting === 'orthogonal' && version >= 1 ? 'orthogonal' : 'straight';
    const rest = { ...state };
    delete rest['defaultConnectorType'];
    return {
      ...(rest as Partial<SettingsState>),
      lastConnector: { ...DEFAULT_CONNECTOR_STYLE, routingMode },
    };
  }
  return state as Partial<SettingsState>;
}

const initialState: SettingsState = {
  lastConnector: DEFAULT_CONNECTOR_STYLE,
  defaultStyleProfileId: null,
  showStaticProperties: true,
  hideDefaultStyleProfiles: false,
  saveIconStyleToProfile: true,
  saveLabelStyleToProfile: true,
  showMinimap: false,
  showSelectionBar: true,
  layerClickFocusShape: false,
  gridOpacity: 100,
  showAgentHighlights: true,
  animationDuration: 300,
  twoFingerWaitMs: DEFAULT_TWO_FINGER_WAIT_MS,
};

/**
 * Settings store.
 *
 * Persists application settings to localStorage.
 *
 * Usage:
 * ```typescript
 * const { lastConnector, setLastConnector } = useSettingsStore();
 *
 * console.log(lastConnector.routingMode); // 'straight'
 *
 * // Remember a new last-used style (merges)
 * setLastConnector({ connectorType: 'erd', startCardinality: 'one', endCardinality: 'many' });
 * ```
 */
export const useSettingsStore = create<SettingsState & SettingsActions>()(
  persist(
    (set, get) => ({
      // State
      ...initialState,

      // Actions
      setLastConnector: (patch: Partial<ConnectorDrawStyle>) => {
        set({ lastConnector: { ...get().lastConnector, ...patch } });
      },

      setDefaultStyleProfileId: (profileId: string | null) => {
        set({ defaultStyleProfileId: profileId });
      },

      toggleShowStaticProperties: () => {
        set({ showStaticProperties: !get().showStaticProperties });
      },

      setShowStaticProperties: (show: boolean) => {
        set({ showStaticProperties: show });
      },

      toggleHideDefaultStyleProfiles: () => {
        set({ hideDefaultStyleProfiles: !get().hideDefaultStyleProfiles });
      },

      setHideDefaultStyleProfiles: (hide: boolean) => {
        set({ hideDefaultStyleProfiles: hide });
      },

      toggleSaveIconStyleToProfile: () => {
        set({ saveIconStyleToProfile: !get().saveIconStyleToProfile });
      },

      setSaveIconStyleToProfile: (save: boolean) => {
        set({ saveIconStyleToProfile: save });
      },

      toggleSaveLabelStyleToProfile: () => {
        set({ saveLabelStyleToProfile: !get().saveLabelStyleToProfile });
      },

      setSaveLabelStyleToProfile: (save: boolean) => {
        set({ saveLabelStyleToProfile: save });
      },

      toggleShowMinimap: () => {
        set({ showMinimap: !get().showMinimap });
      },

      setShowMinimap: (show: boolean) => {
        set({ showMinimap: show });
      },

      setShowSelectionBar: (show: boolean) => {
        set({ showSelectionBar: show });
      },

      toggleLayerClickFocusShape: () => {
        set({ layerClickFocusShape: !get().layerClickFocusShape });
      },

      setLayerClickFocusShape: (focus: boolean) => {
        set({ layerClickFocusShape: focus });
      },

      setGridOpacity: (opacity: number) => {
        set({ gridOpacity: Math.max(0, Math.min(100, opacity)) });
      },

      setShowAgentHighlights: (show: boolean) => {
        set({ showAgentHighlights: show });
      },

      setAnimationDuration: (duration: number) => {
        set({ animationDuration: Math.max(0, Math.min(2000, duration)) });
      },

      setTwoFingerWait: (ms: number) => {
        set({ twoFingerWaitMs: Math.round(Math.max(0, Math.min(MAX_TWO_FINGER_WAIT_MS, ms))) });
      },

      resetSettings: () => {
        set(initialState);
      },
    }),
    {
      name: 'docushark-settings',
      // v1: connector routing default flipped orthogonal → straight.
      // v2: `defaultConnectorType` (routing) → `lastConnector` style object.
      version: 2,
      migrate: (persisted, version) => migrateSettings(persisted, version),
      partialize: (state) => ({
        lastConnector: state.lastConnector,
        defaultStyleProfileId: state.defaultStyleProfileId,
        showStaticProperties: state.showStaticProperties,
        hideDefaultStyleProfiles: state.hideDefaultStyleProfiles,
        saveIconStyleToProfile: state.saveIconStyleToProfile,
        saveLabelStyleToProfile: state.saveLabelStyleToProfile,
        showMinimap: state.showMinimap,
        showSelectionBar: state.showSelectionBar,
        layerClickFocusShape: state.layerClickFocusShape,
        gridOpacity: state.gridOpacity,
        showAgentHighlights: state.showAgentHighlights,
        animationDuration: state.animationDuration,
        twoFingerWaitMs: state.twoFingerWaitMs,
      }),
    }
  )
);
