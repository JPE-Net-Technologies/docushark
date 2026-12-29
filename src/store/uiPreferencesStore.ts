/**
 * UI Preferences store for persisting UI state across sessions.
 *
 * Stores user preferences like expanded/collapsed sections, panel widths, etc.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  DockSide,
  LayoutMode,
  LayoutState,
  PanelId,
  PanelState,
  ReadingWidth,
  ProseMargins,
  SidePanelTabId,
} from '../ui/layout/types';
import type { FileViewerMode } from '../ui/fileViewerMode';
import { LAYOUT_MODES } from '../ui/layout/types';
import { LAYOUT_PRESETS } from '../ui/layout/modes';
import type { MotionPreference } from '../platform/adaptiveBudget';
import { device } from '../platform/device';
import { IS_TAURI } from '../platform/runtime';

export type DocumentBrowserView = 'list' | 'grid';
export type DocumentBrowserSort =
  | 'modified-desc'
  | 'modified-asc'
  | 'name-asc'
  | 'name-desc'
  | 'created-desc'
  | 'size-desc'
  | 'size-asc';
export type DocumentBrowserGroupBy = 'none' | 'collection';

/**
 * Accent hue driving the `--color-primary*` tokens. `'default'` keeps the
 * theme's own accent (navy in light, gold in dark) by adding no override.
 */
/** The light/dark base a custom theme builds on (mirrors themeStore's resolved theme). */
export type ThemeBase = 'light' | 'dark';

/** The user-controllable color slots of a custom theme. */
export type ThemeColorSlot = 'primary' | 'cta' | 'surface' | 'text';

/**
 * A sparse set of color overrides (hex). Only the slots the user set are
 * present; everything else falls through to the base token set in index.css —
 * which is how coverage stays complete (no token can be "missing").
 */
export type ThemeInputs = Partial<Record<ThemeColorSlot, string>>;

/** Per-base custom-theme inputs, so light + dark are customized independently. */
export interface ThemeBuild {
  light: ThemeInputs;
  dark: ThemeInputs;
}

/** Chrome spacing density — tightens/loosens spacing + control heights. */
export type Density = 'compact' | 'normal' | 'spacious';

/** The interface's font (DSK-246): the operating system's, or the bundled Inter. */
export type AppFont = 'system' | 'inter';

/** Prose editor background preset (token-based gradients; `default` = base behavior). */
export type ProseBackground = 'default' | 'flat' | 'glow' | 'aurora';

/** Text caret shape in the prose editor. `bar` = the default thin I-beam caret. */
export type CaretStyle = 'bar' | 'block';

/**
 * Which spellchecker runs in the prose editor.
 * - `custom`: DocuShark's built-in checker (nspell) + the per-document custom
 *   dictionary + "Add to dictionary"; the native browser spellcheck is turned OFF.
 * - `system`: the browser/OS native spellcheck; the custom checker is OFF.
 * - `off`: no spellchecking.
 * Exactly one checker is ever active, so a word is never double-underlined.
 */
export type SpellcheckMode = 'custom' | 'system' | 'off';

/**
 * The spellchecker that runs until the user picks one (DSK-92). Browsers'
 * own checkers know far more words than the built-in dictionary and learn the
 * user's, so the web app uses them. The desktop app keeps the built-in one:
 * Linux's WebKitGTK ships with native spell checking off, and the macOS and
 * Windows webviews haven't been checked.
 */
export const DEFAULT_SPELLCHECK_MODE: SpellcheckMode = IS_TAURI ? 'custom' : 'system';

/**
 * The spellcheck mode a stored payload stands for (DSK-92). A choice made
 * since DSK-92 is kept. Before it, `custom` was the default and was stored for
 * everyone, so it can't be told from a choice and gives way to today's default;
 * `system` and `off` could only have been chosen, so they are kept.
 */
export function resolveSpellcheck(stored: Partial<AppearancePrefs>): {
  spellcheck: SpellcheckMode;
  spellcheckChosen: boolean;
} {
  const mode = stored.spellcheck;
  const valid = mode === 'custom' || mode === 'system' || mode === 'off';
  if (valid && stored.spellcheckChosen === true) return { spellcheck: mode, spellcheckChosen: true };
  if (stored.spellcheckChosen === undefined && (mode === 'system' || mode === 'off')) {
    return { spellcheck: mode, spellcheckChosen: true };
  }
  return { spellcheck: DEFAULT_SPELLCHECK_MODE, spellcheckChosen: false };
}

/** Bounds for the interface-size (UI scale) multiplier. */
export const UI_SCALE_MIN = 0.9;
export const UI_SCALE_MAX = 1.25;

/** App-wide appearance preferences. (Theme light/dark base lives in `themeStore`.) */
export interface AppearancePrefs {
  /** Custom-theme color overrides per base; empty objects = the base defaults. */
  themeInputs: ThemeBuild;
  /** Interface-motion preference; fed into the adaptive motion budget. */
  motion: MotionPreference;
  /** Spacing density (chrome only). */
  density: Density;
  /** Interface font (chrome only; documents have their own, DSK-246). */
  appFont: AppFont;
  /** Interface size multiplier (rem root scale); clamped to [0.9, 1.25]. */
  uiScale: number;
  /** Prose editor background preset. */
  proseBackground: ProseBackground;
  /** Prose caret shape. */
  caretStyle: CaretStyle;
  /** Smooth (gliding) caret in the prose editor. Opt-out — on by default;
   *  forced off when `motion` resolves to reduced. */
  smoothCaret: boolean;
  /** Custom prose caret color — any CSS color (incl. `var(--token)` so it can
   *  track the theme). `null` follows the default (theme text color). Applies to
   *  the custom caret (block / smooth). */
  caretColor: string | null;
  /** Which spellchecker runs in the prose editor (custom dictionary / system /
   *  off). Drives both the custom decorations and the native `spellcheck` attr. */
  spellcheck: SpellcheckMode;
  /** Whether `spellcheck` is the user's own choice (DSK-92). While it isn't, the
   *  platform's default applies (`DEFAULT_SPELLCHECK_MODE`), and follows that
   *  default if it changes. Absent from payloads saved before DSK-92. */
  spellcheckChosen?: boolean;
  /** Rounded corners on prose tables. Opt-out — on by default (JP-416). */
  roundedTables: boolean;
  /** Formatting floats above selected prose text (DSK-200). Opt-out; on by default. */
  selectionBubble: boolean;
  /**
   * Translucent ("glass") chrome on floating surfaces — the settings sheet and
   * the layout menu. Opt-out; on by default (JP-253).
   *
   * `backdrop-filter` makes the compositor read back and blur what is behind the
   * surface, and re-run whenever that changes. One blurred surface per floating
   * panel is cheap; the escape hatch exists because the Tauri shell runs
   * WebKitGTK, where this is historically weaker than Chromium. Turning it off
   * resolves every glass token back to the opaque surfaces.
   */
  glass: boolean;
}

/**
 * UI preferences state.
 */
export interface UIPreferencesState {
  /** Expanded state of property panel sections */
  expandedSections: Record<string, boolean>;
  /** Unit used to display/edit shape rotation in the property panel. */
  rotationUnit: 'degrees' | 'radians';
  /** Property panel width */
  propertyPanelWidth: number;
  /**
   * Width (px) of the secondary canvas pane in the Relaxed `split` focus — the
   * draggable divider between the prose editor and the canvas. App-level.
   * `null` means "no explicit width yet" — a responsive ~50/50 CSS default
   * governs until the user drags the divider (which stores a concrete px).
   */
  relaxedSplitCanvasWidth: number | null;
  /** Document browser layout */
  documentBrowserView: DocumentBrowserView;
  /** Document browser sort key */
  documentBrowserSort: DocumentBrowserSort;
  /** Document browser grouping mode */
  documentBrowserGroupBy: DocumentBrowserGroupBy;
  /** Per-collection collapsed state in the browser (collectionId -> collapsed). */
  documentBrowserCollapsed: Record<string, boolean>;
  /**
   * Whether the one-time "how storage works" toast has been shown after a
   * Cloud workspace connect. Persisted so it fires at most once per browser.
   */
  storageInfoToastSeen: boolean;
  /**
   * Whether the one-time "install DocuShark" PWA hint has been shown/dismissed.
   * Persisted so the install toast nags at most once per browser. Web-only.
   */
  installAppHintSeen: boolean;
  /**
   * The "View only" notice has been permanently dismissed (JP-464). The
   * notice is a one-time explanation, not status: it auto-retires after a
   * few seconds anyway, and dismissing it says "I know, stop showing me."
   * App-level, not per document — the fact doesn't change per document.
   */
  viewOnlyNoticeDismissed: boolean;
  /**
   * The person's order of the writing ribbon's Home groups (DSK-255), or null
   * for the default. App-level. Read through `normalizeHomeOrder`, so a group
   * added later still appears, in its default place.
   */
  ribbonHomeOrder: string[] | null;
  /** Paper Mode: the prose shown as the PDF's pages (DSK-48). Per device. */
  paperMode: boolean;
  /**
   * The tab the shared side panel shows when Layers docks beside Properties
   * (DSK-26). Per device. Additive: state saved before it existed hydrates with
   * the default through `merge`, and an older build ignores it, so there's no
   * version bump.
   */
  sidePanelTab: SidePanelTabId;
  /** Layout manager slice — modes, per-doc memory, per-mode overrides, chrome. */
  layout: LayoutState;
  /** Appearance slice — accent + motion (theme is in `themeStore`). */
  appearancePrefs: AppearancePrefs;
  /**
   * Persisted top-left (viewport px) of the floating collaboration indicator.
   * `null` = use the default top-right anchor; the user's first drag pins it.
   * App-level (not per-doc), clamped into the viewport at render time.
   */
  collabIndicatorPos: { x: number; y: number } | null;
  /**
   * Persisted bounds (viewport px) of the floating file viewer (JP-398).
   * `null` = right-side default sized to the window; the first drag/resize
   * pins it. App-level (a placement preference, not per-doc state), clamped
   * into the viewport at render time.
   */
  floatingViewerBounds: { x: number; y: number; w: number; h: number } | null;
  /** How an open file shows: the last way chosen, where the window has room for it (`resolveViewerMode`). */
  fileViewerMode: FileViewerMode;
  /** The docked file pane's width (px), or null for half the room until its divider is dragged. */
  filePaneWidth: number | null;
  /**
   * Whether the user accepted the experimental mobile-preview layout (JP-332).
   * Persisted so the one-time prompt fires at most once per browser. Gates the
   * mobile chrome together with `forceDesktopSite` — see `useMobileAdaptation`.
   */
  mobilePreviewAccepted: boolean;
  /**
   * Whether the user opted out of the mobile preview — force the desktop layout
   * even on a small touch screen. Re-enabled from Settings → Appearance.
   */
  forceDesktopSite: boolean;
}

/**
 * UI preferences actions.
 */
export interface UIPreferencesActions {
  /** Toggle a section's expanded state */
  toggleSection: (sectionId: string) => void;
  /** Set a section's expanded state */
  setSection: (sectionId: string, expanded: boolean) => void;
  /** Set many sections' expanded state at once (e.g. expand/collapse all). */
  setSections: (sectionIds: string[], expanded: boolean) => void;
  /** Set the rotation display unit. */
  setRotationUnit: (unit: 'degrees' | 'radians') => void;
  /** Check if a section is expanded */
  isSectionExpanded: (sectionId: string, defaultExpanded?: boolean) => boolean;
  /** Set property panel width */
  setPropertyPanelWidth: (width: number) => void;
  /** Set the Relaxed split secondary-canvas width (px). */
  setRelaxedSplitCanvasWidth: (width: number | null) => void;
  /** Pin the floating collaboration indicator's top-left (viewport px). */
  setCollabIndicatorPos: (pos: { x: number; y: number }) => void;
  /** Pin the floating file viewer's bounds (viewport px). */
  setFloatingViewerBounds: (bounds: { x: number; y: number; w: number; h: number }) => void;
  setFileViewerMode: (mode: FileViewerMode) => void;
  setFilePaneWidth: (width: number | null) => void;
  /** Set the document browser view (list/grid) */
  setDocumentBrowserView: (view: DocumentBrowserView) => void;
  /** Set the document browser sort key */
  setDocumentBrowserSort: (sort: DocumentBrowserSort) => void;
  /** Set the document browser grouping mode */
  setDocumentBrowserGroupBy: (groupBy: DocumentBrowserGroupBy) => void;
  /** Toggle a collection's collapsed state in the document browser */
  toggleDocumentBrowserGroupCollapsed: (collectionId: string) => void;
  /** Record that the one-time storage-info toast has been shown. */
  markStorageInfoToastSeen: () => void;
  /** Record that the one-time install-app PWA hint has been shown/dismissed. */
  markInstallAppHintSeen: () => void;
  /** Permanently dismiss the "View only" notice (JP-464). */
  dismissViewOnlyNotice: () => void;
  /** Set the Home groups' order, or null to go back to the default (DSK-255). */
  setRibbonHomeOrder: (order: readonly string[] | null) => void;
  /** Turn Paper Mode on or off (DSK-48). */
  setPaperMode: (paperMode: boolean) => void;
  /** Show this tab of the shared side panel (DSK-26). */
  setSidePanelTab: (tab: SidePanelTabId) => void;
  /** Accept (or clear) the experimental mobile-preview layout. */
  setMobilePreviewAccepted: (accepted: boolean) => void;
  /** Force the desktop layout on a touch device (mobile-preview opt-out). */
  setForceDesktopSite: (force: boolean) => void;

  // ── Layout actions (low-level; the `useLayout` hook composes ergonomic
  // "infer current mode" wrappers on top of these for normal call sites.)

  /** Set the single app-level active layout. */
  setDefaultLayout: (mode: LayoutMode) => void;
  /** Override a panel's dock side within a specific layout. */
  setPanelDockFor: (mode: LayoutMode, panel: PanelId, dock: DockSide) => void;
  /** Override a panel's visibility within a specific layout. */
  setPanelVisibleFor: (mode: LayoutMode, panel: PanelId, visible: boolean) => void;
  /** Override a panel's width within a specific layout. */
  setPanelWidthFor: (mode: LayoutMode, panel: PanelId, width: number) => void;
  /** Toggle a panel's pinned state within a specific layout. */
  togglePinFor: (mode: LayoutMode, panel: PanelId) => void;
  /** Set the custom-chrome opt-in flag. */
  setCustomChrome: (enabled: boolean) => void;
  /** Set how wide the prose reading column may grow (app-level). */
  setReadingWidth: (width: ReadingWidth) => void;
  /** Set the space beside the text (DSK-90). */
  setProseMargins: (margins: ProseMargins) => void;
  /** Drop all per-layout customization, preserving defaultMode + customChrome. */
  resetLayoutCustomization: () => void;

  // ── Appearance actions
  /** Set (or clear, with `undefined`) one color slot of a base's custom theme. */
  setThemeInput: (base: ThemeBase, slot: ThemeColorSlot, value: string | undefined) => void;
  /** Replace one base's inputs wholesale (presets, "Surprise me", import). */
  setThemeInputs: (base: ThemeBase, inputs: ThemeInputs) => void;
  /** Clear all custom-theme inputs (both bases → base defaults). */
  resetThemeBuild: () => void;
  /** Set the interface motion preference. */
  setMotion: (motion: MotionPreference) => void;
  /** Set the custom prose caret color (`null` = follow the theme). */
  setCaretColor: (caretColor: string | null) => void;
  /** Set which spellchecker runs in the prose editor. */
  setSpellcheckMode: (spellcheck: SpellcheckMode) => void;
  /** Set the spacing density. */
  setDensity: (density: Density) => void;
  setAppFont: (appFont: AppFont) => void;
  /** Set the prose caret shape. */
  setCaretStyle: (caretStyle: CaretStyle) => void;
  /** Toggle the smooth (gliding) caret. */
  setSmoothCaret: (smoothCaret: boolean) => void;
  /** Toggle rounded corners on prose tables. */
  setRoundedTables: (roundedTables: boolean) => void;
  /** Toggle the formatting bubble on selected prose text. */
  setSelectionBubble: (selectionBubble: boolean) => void;
  /** Toggle translucent ("glass") chrome on floating surfaces. */
  setGlass: (glass: boolean) => void;
  /** Set the interface size multiplier (clamped to [0.9, 1.25]). */
  setUiScale: (uiScale: number) => void;
  /** Set the prose editor background preset. */
  setProseBackground: (proseBackground: ProseBackground) => void;

  /** Reset to initial state */
  reset: () => void;
}

/**
 * Default expanded state for sections.
 */
const DEFAULT_EXPANDED: Record<string, boolean> = {
  appearance: true,
  label: true,
  position: false,
  size: false,
  endpoints: false,
  group: true,
};

/**
 * Empty per-mode override map — each layout starts with no user deltas; the
 * preset table in `modes.ts` provides the defaults.
 */
const EMPTY_MODE_OVERRIDES: LayoutState['modeOverrides'] = {
  relaxed: {},
  designer: {},
  technician: {},
  power: {},
};

/** Initial layout state — Relaxed default, no overrides, native chrome. */
const initialLayoutState: LayoutState = {
  defaultMode: 'relaxed',
  modeOverrides: EMPTY_MODE_OVERRIDES,
  customChrome: false,
  readingWidth: 'normal',
  proseMargins: 'normal',
};

/**
 * Hex values of the legacy accent enum (JP-255), per base — used by the v5→v6
 * migration to carry a user's accent choice forward as a custom Primary. Mirrors
 * the old `[data-accent]` rules removed from index.css. `default` → no override.
 */
const LEGACY_ACCENT_HEX: Record<string, { light: string; dark: string }> = {
  teal: { light: '#0f766e', dark: '#5eead4' },
  violet: { light: '#6d28d9', dark: '#c4b5fd' },
  amber: { light: '#b45309', dark: '#fcd34d' },
  rose: { light: '#be123c', dark: '#fda4af' },
};

/**
 * Initial appearance prefs — base theme (no color overrides), follow-system
 * motion, scale 1. Density seeds from the input type on first run (touch gets
 * roomier hit targets); a persisted choice always wins via the persist merge.
 */
const initialAppearancePrefs: AppearancePrefs = {
  themeInputs: { light: {}, dark: {} },
  motion: 'system',
  density: device.isTouch() ? 'spacious' : 'normal',
  appFont: 'system',
  uiScale: 1,
  proseBackground: 'default',
  caretStyle: 'bar',
  smoothCaret: true,
  caretColor: null,
  // The default before DSK-92, kept here because the migrations below spread
  // these values under older payloads, where `custom` must read as "not
  // chosen" (resolveSpellcheck) and a stored `system` as a choice. The initial
  // state and the persist merge put in the real default.
  spellcheck: 'custom',
  roundedTables: true,
  selectionBubble: true,
  glass: true,
};

/** Clamp a UI-scale value into the supported range. */
function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, value));
}

/**
 * Initial state.
 */
const initialState: UIPreferencesState = {
  expandedSections: { ...DEFAULT_EXPANDED },
  rotationUnit: 'degrees',
  propertyPanelWidth: 240,
  relaxedSplitCanvasWidth: null,
  documentBrowserView: 'list',
  documentBrowserSort: 'modified-desc',
  documentBrowserGroupBy: 'none',
  documentBrowserCollapsed: {},
  storageInfoToastSeen: false,
  installAppHintSeen: false,
  viewOnlyNoticeDismissed: false,
  ribbonHomeOrder: null,
  paperMode: false,
  sidePanelTab: 'properties',
  layout: initialLayoutState,
  appearancePrefs: { ...initialAppearancePrefs, spellcheck: DEFAULT_SPELLCHECK_MODE, spellcheckChosen: false },
  collabIndicatorPos: null,
  floatingViewerBounds: null,
  fileViewerMode: 'docked',
  filePaneWidth: null,
  mobilePreviewAccepted: false,
  forceDesktopSite: false,
};

/**
 * Merge a single panel override into a layout's existing overrides without
 * dropping fields the caller didn't touch.
 */
/**
 * Move the Pages sidebar's stored dock to the left, once (DSK-263).
 *
 * The sidebar (the `navigator` panel) now docks on the left by default. An
 * override written while the default was `right` carries `dock: 'right'`
 * whether or not anyone chose it, because `mergePanelOverride` stores the
 * whole state, so this moves it once and records that it has; a dock chosen
 * after that is left alone. No version bump: a rollback keeps the overrides
 * and only reads the dock from its own preset.
 */
export function movePagesSidebarLeft(layout: LayoutState): LayoutState {
  if (layout.pagesSidebarMovedLeft) return layout;
  const modeOverrides = { ...layout.modeOverrides };
  for (const mode of LAYOUT_MODES) {
    const navigator = modeOverrides[mode]?.navigator;
    if (navigator?.dock === 'right') {
      modeOverrides[mode] = { ...modeOverrides[mode], navigator: { ...navigator, dock: 'left' } };
    }
  }
  return { ...layout, modeOverrides, pagesSidebarMovedLeft: true };
}

function mergePanelOverride(
  current: LayoutState['modeOverrides'],
  mode: LayoutMode,
  panel: PanelId,
  patch: Partial<PanelState>
): LayoutState['modeOverrides'] {
  const modeMap = current[mode];
  const existing = modeMap[panel];
  // Unspecified keys inherit from the layout PRESET, not hard-coded defaults.
  // A patch that only sets e.g. `pinned` or `width` must NOT fabricate
  // `visible: true`, or it flips a preset-hidden panel (Relaxed Properties)
  // into a permanently-docked one — the "pinning / resizing makes Properties
  // stick visible in Relaxed" bugs.
  const preset = LAYOUT_PRESETS[mode][panel];
  const merged: PanelState = {
    dock: patch.dock ?? existing?.dock ?? preset.dock,
    visible: patch.visible ?? existing?.visible ?? preset.visible,
    order: patch.order ?? existing?.order ?? preset.order,
    ...(patch.width !== undefined ? { width: patch.width } : existing?.width !== undefined ? { width: existing.width } : preset.width !== undefined ? { width: preset.width } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : existing?.pinned !== undefined ? { pinned: existing.pinned } : preset.pinned !== undefined ? { pinned: preset.pinned } : {}),
  };
  return {
    ...current,
    [mode]: { ...modeMap, [panel]: merged },
  };
}

/**
 * Read the legacy split-pane width key into a layout override on first migration
 * so users don't lose their preferred document panel width. The width-only
 * patch preserves the preset's dock and visibility for every layout.
 */
function adoptLegacySplitPaneWidth(layout: LayoutState): LayoutState {
  try {
    const saved = localStorage.getItem('docushark-split-pane-width');
    if (!saved) return layout;
    const width = parseInt(saved, 10);
    if (!Number.isFinite(width) || width < 200 || width > 600) return layout;
    let next = layout.modeOverrides;
    for (const mode of LAYOUT_MODES) {
      next = mergePanelOverride(next, mode, 'document', { width });
    }
    return { ...layout, modeOverrides: next };
  } catch {
    return layout;
  }
}

/**
 * UI preferences store.
 *
 * Persists UI preferences like expanded sections to localStorage.
 *
 * Usage:
 * ```typescript
 * const { isSectionExpanded, toggleSection } = useUIPreferencesStore();
 *
 * // Check if section is expanded
 * const isExpanded = isSectionExpanded('appearance', true);
 *
 * // Toggle section
 * toggleSection('appearance');
 * ```
 */
export const useUIPreferencesStore = create<UIPreferencesState & UIPreferencesActions>()(
  persist(
    (set, get) => ({
      // State
      ...initialState,

      // Actions
      toggleSection: (sectionId: string) => {
        const { expandedSections } = get();
        const currentState = expandedSections[sectionId] ?? DEFAULT_EXPANDED[sectionId] ?? true;
        set({
          expandedSections: {
            ...expandedSections,
            [sectionId]: !currentState,
          },
        });
      },

      setSection: (sectionId: string, expanded: boolean) => {
        const { expandedSections } = get();
        set({
          expandedSections: {
            ...expandedSections,
            [sectionId]: expanded,
          },
        });
      },

      setSections: (sectionIds: string[], expanded: boolean) => {
        if (sectionIds.length === 0) return;
        const { expandedSections } = get();
        const next = { ...expandedSections };
        for (const id of sectionIds) next[id] = expanded;
        set({ expandedSections: next });
      },

      setRotationUnit: (unit) => set({ rotationUnit: unit }),

      isSectionExpanded: (sectionId: string, defaultExpanded?: boolean): boolean => {
        const { expandedSections } = get();
        if (sectionId in expandedSections) {
          return expandedSections[sectionId] ?? true;
        }
        if (defaultExpanded !== undefined) {
          return defaultExpanded;
        }
        return DEFAULT_EXPANDED[sectionId] ?? true;
      },

      setPropertyPanelWidth: (width: number) => {
        set({ propertyPanelWidth: width });
      },

      setRelaxedSplitCanvasWidth: (width: number | null) => {
        set({ relaxedSplitCanvasWidth: width });
      },

      setCollabIndicatorPos: (pos: { x: number; y: number }) => {
        set({ collabIndicatorPos: { x: pos.x, y: pos.y } });
      },

      setFloatingViewerBounds: (bounds: { x: number; y: number; w: number; h: number }) => {
        set({ floatingViewerBounds: { ...bounds } });
      },

      setFileViewerMode: (mode: FileViewerMode) => set({ fileViewerMode: mode }),
      setFilePaneWidth: (width: number | null) => set({ filePaneWidth: width }),

      setDocumentBrowserView: (view) => set({ documentBrowserView: view }),
      setDocumentBrowserSort: (sort) => set({ documentBrowserSort: sort }),
      setDocumentBrowserGroupBy: (groupBy) => set({ documentBrowserGroupBy: groupBy }),
      toggleDocumentBrowserGroupCollapsed: (collectionId) => {
        const { documentBrowserCollapsed } = get();
        set({
          documentBrowserCollapsed: {
            ...documentBrowserCollapsed,
            [collectionId]: !documentBrowserCollapsed[collectionId],
          },
        });
      },

      markStorageInfoToastSeen: () => set({ storageInfoToastSeen: true }),

      markInstallAppHintSeen: () => set({ installAppHintSeen: true }),

      dismissViewOnlyNotice: () => set({ viewOnlyNoticeDismissed: true }),

      setRibbonHomeOrder: (order) => set({ ribbonHomeOrder: order ? [...order] : null }),

      setPaperMode: (paperMode) => set({ paperMode }),

      setSidePanelTab: (sidePanelTab) => set({ sidePanelTab }),

      setMobilePreviewAccepted: (accepted) => set({ mobilePreviewAccepted: accepted }),
      setForceDesktopSite: (force) => set({ forceDesktopSite: force }),

      setDefaultLayout: (mode) => {
        set({ layout: { ...get().layout, defaultMode: mode } });
      },

      setPanelDockFor: (mode, panel, dock) => {
        const { layout } = get();
        set({
          layout: {
            ...layout,
            modeOverrides: mergePanelOverride(layout.modeOverrides, mode, panel, { dock }),
          },
        });
      },

      setPanelVisibleFor: (mode, panel, visible) => {
        const { layout } = get();
        set({
          layout: {
            ...layout,
            modeOverrides: mergePanelOverride(layout.modeOverrides, mode, panel, { visible }),
          },
        });
      },

      setPanelWidthFor: (mode, panel, width) => {
        const { layout } = get();
        set({
          layout: {
            ...layout,
            modeOverrides: mergePanelOverride(layout.modeOverrides, mode, panel, { width }),
          },
        });
      },

      togglePinFor: (mode, panel) => {
        const { layout } = get();
        const current = layout.modeOverrides[mode][panel]?.pinned ?? false;
        set({
          layout: {
            ...layout,
            modeOverrides: mergePanelOverride(
              layout.modeOverrides,
              mode,
              panel,
              { pinned: !current }
            ),
          },
        });
      },

      setCustomChrome: (enabled) => {
        set({ layout: { ...get().layout, customChrome: enabled } });
      },

      setReadingWidth: (width) => {
        set({ layout: { ...get().layout, readingWidth: width } });
      },

      setProseMargins: (margins) => {
        set({ layout: { ...get().layout, proseMargins: margins } });
      },

      resetLayoutCustomization: () => {
        const { layout } = get();
        set({
          layout: {
            ...layout,
            modeOverrides: EMPTY_MODE_OVERRIDES,
          },
        });
      },

      setThemeInput: (base, slot, value) => {
        const { appearancePrefs } = get();
        const baseInputs = { ...appearancePrefs.themeInputs[base] };
        if (value === undefined) {
          delete baseInputs[slot];
        } else {
          baseInputs[slot] = value;
        }
        set({
          appearancePrefs: {
            ...appearancePrefs,
            themeInputs: { ...appearancePrefs.themeInputs, [base]: baseInputs },
          },
        });
      },

      setThemeInputs: (base, inputs) => {
        const { appearancePrefs } = get();
        set({
          appearancePrefs: {
            ...appearancePrefs,
            themeInputs: { ...appearancePrefs.themeInputs, [base]: { ...inputs } },
          },
        });
      },

      resetThemeBuild: () => {
        set({
          appearancePrefs: { ...get().appearancePrefs, themeInputs: { light: {}, dark: {} } },
        });
      },

      setMotion: (motion) => {
        set({ appearancePrefs: { ...get().appearancePrefs, motion } });
      },

      setDensity: (density) => {
        set({ appearancePrefs: { ...get().appearancePrefs, density } });
      },

      setAppFont: (appFont) => {
        set({ appearancePrefs: { ...get().appearancePrefs, appFont } });
      },

      setUiScale: (uiScale) => {
        set({ appearancePrefs: { ...get().appearancePrefs, uiScale: clampUiScale(uiScale) } });
      },

      setProseBackground: (proseBackground) => {
        set({ appearancePrefs: { ...get().appearancePrefs, proseBackground } });
      },

      setCaretStyle: (caretStyle) => {
        set({ appearancePrefs: { ...get().appearancePrefs, caretStyle } });
      },

      setSmoothCaret: (smoothCaret) => {
        set({ appearancePrefs: { ...get().appearancePrefs, smoothCaret } });
      },

      setRoundedTables: (roundedTables) => {
        set({ appearancePrefs: { ...get().appearancePrefs, roundedTables } });
      },

      setSelectionBubble: (selectionBubble) => {
        set({ appearancePrefs: { ...get().appearancePrefs, selectionBubble } });
      },

      setGlass: (glass) => {
        set({ appearancePrefs: { ...get().appearancePrefs, glass } });
      },

      setCaretColor: (caretColor) => {
        set({ appearancePrefs: { ...get().appearancePrefs, caretColor } });
      },

      setSpellcheckMode: (spellcheck) => {
        set({ appearancePrefs: { ...get().appearancePrefs, spellcheck, spellcheckChosen: true } });
      },

      reset: () => {
        set(initialState);
      },
    }),
    {
      name: 'docushark-ui-preferences',
      version: 14,
      partialize: (state) => ({
        expandedSections: state.expandedSections,
        rotationUnit: state.rotationUnit,
        propertyPanelWidth: state.propertyPanelWidth,
        relaxedSplitCanvasWidth: state.relaxedSplitCanvasWidth,
        documentBrowserView: state.documentBrowserView,
        documentBrowserSort: state.documentBrowserSort,
        documentBrowserGroupBy: state.documentBrowserGroupBy,
        documentBrowserCollapsed: state.documentBrowserCollapsed,
        storageInfoToastSeen: state.storageInfoToastSeen,
        installAppHintSeen: state.installAppHintSeen,
        viewOnlyNoticeDismissed: state.viewOnlyNoticeDismissed,
        ribbonHomeOrder: state.ribbonHomeOrder,
        paperMode: state.paperMode,
        sidePanelTab: state.sidePanelTab,
        layout: state.layout,
        appearancePrefs: state.appearancePrefs,
        collabIndicatorPos: state.collabIndicatorPos,
        floatingViewerBounds: state.floatingViewerBounds,
        fileViewerMode: state.fileViewerMode,
        filePaneWidth: state.filePaneWidth,
        mobilePreviewAccepted: state.mobilePreviewAccepted,
        forceDesktopSite: state.forceDesktopSite,
      }),
      migrate: (persisted, fromVersion) => {
        // Cast away the loose persisted-state typing — older payloads carry
        // shapes that no longer fit the current type. We re-narrow as we go.
        const next = (persisted ?? {}) as Record<string, unknown>;
        let layout = next['layout'] as LayoutState | undefined;
        // v0 → v1: layout slice didn't exist; adopt initial layout state and
        // pull the legacy split-pane width into the document panel override
        // so user width survives.
        if (fromVersion < 1 || !layout) {
          layout = adoptLegacySplitPaneWidth(initialLayoutState);
        }
        // v1 → v2: PanelState gained explicit `visible`; `dock: 'hidden'`
        // collapses into `visible: false` while preserving the user's side.
        if (fromVersion < 2 && layout.modeOverrides) {
          const upgraded: LayoutState['modeOverrides'] = {
            relaxed: {},
            designer: {},
            technician: {},
            power: {},
          };
          const oldOverrides = layout.modeOverrides as unknown as Record<
            LayoutMode,
            Record<string, Record<string, unknown>>
          >;
          for (const mode of LAYOUT_MODES) {
            const modeMap = oldOverrides[mode] ?? {};
            const upgradedMap: Partial<Record<PanelId, PanelState>> = {};
            for (const [panel, raw] of Object.entries(modeMap)) {
              const r = raw as { dock?: string; visible?: boolean; order?: number; width?: number; pinned?: boolean };
              const wasHidden = r.dock === 'hidden';
              const presetDock = LAYOUT_PRESETS[mode][panel as PanelId]?.dock ?? 'right';
              const side: DockSide =
                wasHidden
                  ? presetDock
                  : r.dock === 'left' || r.dock === 'right'
                    ? r.dock
                    : presetDock;
              upgradedMap[panel as PanelId] = {
                dock: side,
                visible: wasHidden ? false : (r.visible ?? true),
                order: r.order ?? 0,
                ...(r.width !== undefined ? { width: r.width } : {}),
                ...(r.pinned !== undefined ? { pinned: r.pinned } : {}),
              };
            }
            upgraded[mode] = upgradedMap;
          }
          layout = { ...layout, modeOverrides: upgraded };
        }
        // v2 → v3: layout became app-level; drop the per-document `perDoc` map.
        // The active mode falls back to `defaultMode`, which is preserved.
        if (fromVersion < 3 && layout && 'perDoc' in (layout as unknown as Record<string, unknown>)) {
          const { perDoc: _dropped, ...rest } = layout as LayoutState & {
            perDoc?: unknown;
          };
          void _dropped;
          layout = rest as LayoutState;
        }
        next['layout'] = layout;
        // v3 → v4: added the appearance slice (accent + motion). Default it so
        // existing behavior is preserved (theme's own accent, follow-system
        // motion); the `merge` below also backstops this.
        if (fromVersion < 4) {
          next['appearancePrefs'] = next['appearancePrefs'] ?? { ...initialAppearancePrefs };
        }
        // v4 → v5: the appearance slice gained density + uiScale. Fill any
        // missing fields from the defaults without clobbering accent/motion.
        if (fromVersion < 5) {
          next['appearancePrefs'] = {
            ...initialAppearancePrefs,
            ...((next['appearancePrefs'] as Partial<AppearancePrefs> | undefined) ?? {}),
          };
        }
        // v5 → v6: accent enum → custom-theme Primary (both bases). The old
        // `[data-accent]` rules are gone; a user's accent choice is preserved as
        // a Primary override so their look survives. `default` → no override.
        if (fromVersion < 6) {
          const ap = (next['appearancePrefs'] as Record<string, unknown> | undefined) ?? {};
          const accent = typeof ap['accent'] === 'string' ? (ap['accent'] as string) : 'default';
          const hex = LEGACY_ACCENT_HEX[accent];
          const themeInputs: ThemeBuild = hex
            ? { light: { primary: hex.light }, dark: { primary: hex.dark } }
            : { light: {}, dark: {} };
          delete ap['accent'];
          next['appearancePrefs'] = { ...ap, themeInputs };
        }
        // v6 → v7: document "groups" became "collections". The browser grouping
        // axis value `'group'` → `'collection'`; the retired `'relay'` axis
        // degrades to `'none'`. (Per-document membership itself lives in the
        // separate `collectionStore`; this only migrates the browser's group-by
        // preference so an old value doesn't render as an unknown axis.)
        if (fromVersion < 7) {
          const axis = next['documentBrowserGroupBy'];
          next['documentBrowserGroupBy'] = axis === 'group' ? 'collection' : axis === 'collection' ? 'collection' : 'none';
        }
        // v7 → v8: added the floating collaboration-indicator position. Default
        // to `null` (the top-right anchor) so existing users see no change until
        // they first drag it. (The `merge` below also backstops this.)
        if (fromVersion < 8) {
          next['collabIndicatorPos'] = next['collabIndicatorPos'] ?? null;
        }
        // v8 → v9: the Relaxed split-canvas width became responsive-by-default
        // (`null` = use the ~50/50 CSS clamp). The old hard default was 480px,
        // which rendered as a cramped ~33% pane on wide screens. Reset that
        // exact legacy default to `null` so existing users get the responsive
        // split; any other value is a deliberate drag and is preserved.
        if (fromVersion < 9) {
          if (next['relaxedSplitCanvasWidth'] === 480) {
            next['relaxedSplitCanvasWidth'] = null;
          }
        }
        // v9 → v10: appearance slice gained caretStyle + smoothCaret. Fill any
        // missing fields from defaults (bar caret, smooth on) without clobbering
        // existing appearance choices. (The `merge` below also backstops this.)
        if (fromVersion < 10) {
          next['appearancePrefs'] = {
            ...initialAppearancePrefs,
            ...((next['appearancePrefs'] as Partial<AppearancePrefs> | undefined) ?? {}),
          };
        }
        // v10 → v11: added the experimental mobile-preview flags (JP-332).
        // Default both to false (never prompted, not opted out) so existing
        // users are unaffected until they hit the gate. An explicit persisted
        // value is preserved. (The `merge` below also backstops these top-level
        // booleans.)
        if (fromVersion < 11) {
          next['mobilePreviewAccepted'] = next['mobilePreviewAccepted'] ?? false;
          next['forceDesktopSite'] = next['forceDesktopSite'] ?? false;
        }
        // v11 → v12: added the one-time install-app PWA hint flag. Default false
        // (never shown) so existing users get the hint once, like a new install.
        if (fromVersion < 12) {
          next['installAppHintSeen'] = next['installAppHintSeen'] ?? false;
          next['viewOnlyNoticeDismissed'] = next['viewOnlyNoticeDismissed'] ?? false;
        }
        // v12 → v13: appearance slice gained roundedTables (JP-416). Default on
        // (opt-out) without clobbering existing appearance choices. (The `merge`
        // below also backstops this.)
        if (fromVersion < 13) {
          next['appearancePrefs'] = {
            ...initialAppearancePrefs,
            ...((next['appearancePrefs'] as Partial<AppearancePrefs> | undefined) ?? {}),
          };
        }
        // v13 → v14: appearance slice gained `glass` (JP-253). Default on
        // (opt-out), preserving every existing appearance choice.
        if (fromVersion < 14) {
          next['appearancePrefs'] = {
            ...initialAppearancePrefs,
            ...((next['appearancePrefs'] as Partial<AppearancePrefs> | undefined) ?? {}),
          };
        }
        return next as unknown as UIPreferencesState;
      },
      merge: (persisted, current) => {
        // Hand-rolled merge so partial persisted state (e.g. missing layout
        // sub-fields after a future migration) doesn't crash hydration.
        const p = (persisted ?? {}) as Partial<UIPreferencesState>;
        const layout: LayoutState = movePagesSidebarLeft({
          ...initialLayoutState,
          ...(p.layout ?? {}),
          modeOverrides: {
            ...EMPTY_MODE_OVERRIDES,
            ...(p.layout?.modeOverrides ?? {}),
          },
        });
        const persistedAp = (p.appearancePrefs ?? {}) as Partial<AppearancePrefs>;
        const appearancePrefs: AppearancePrefs = {
          ...initialAppearancePrefs,
          ...persistedAp,
          // Always materialize both bases so the applier can index safely.
          themeInputs: {
            light: { ...(persistedAp.themeInputs?.light ?? {}) },
            dark: { ...(persistedAp.themeInputs?.dark ?? {}) },
          },
          // Unchosen means the platform's default, even where an older build
          // stored its own default (DSK-92).
          ...resolveSpellcheck(persistedAp),
        };
        return { ...current, ...p, layout, appearancePrefs };
      },
    }
  )
);
