/**
 * Layout manager types — the four named layouts, their panels, and the per-mode
 * customization overrides users can apply.
 *
 * See the UX Components doc (Linear) for the philosophy behind these names.
 */

/** Named layout modes. Phase A ships these four; Zen is backlogged. */
export type LayoutMode = 'relaxed' | 'designer' | 'technician' | 'power';

/** Side panels addressable by the layout system. */
export type PanelId = 'document' | 'properties' | 'layers' | 'navigator';

/** Which side of the canvas a panel docks to when visible. */
export type DockSide = 'left' | 'right';

/**
 * The tabs of the side panel that Properties and Layers share when they dock on
 * the same side (DSK-26). See `layersPlacement`.
 */
export type SidePanelTabId = 'properties' | 'layers';

/**
 * Focus within the writing-first Relaxed layout. `write` is prose-only (canvas
 * one tap away), `split` shows prose alongside a secondary canvas, `diagram`
 * promotes the canvas to primary. Ephemeral app-level UI state (sessionStore),
 * never persisted. On a `compact` viewport `split` is unavailable — the same
 * single-pane shape the future mobile layout will reuse.
 */
export type RelaxedFocus = 'write' | 'split' | 'diagram';

/**
 * The two editing surfaces (DSK-211). The shared chrome describes whichever one
 * you're working in: the only one on screen, or the one last focused or pointed
 * at when both are. See `resolveActiveSurface` in ui/layout/modes.ts.
 */
export type EditingSurface = 'prose' | 'canvas';

/**
 * Per-panel state within a given layout. `dock` always holds a side (so the
 * user's preferred side survives a hide-then-show round trip); `visible`
 * drives rendering.
 */
export interface PanelState {
  /** Side the panel lives on when visible. Never lost when toggled off. */
  dock: DockSide;
  /** Whether to render the panel at all. */
  visible: boolean;
  /** Position within the dock side; 0 is closest to the canvas. */
  order: number;
  /** Pixel width when docked or pinned; undefined falls back to panel default. */
  width?: number;
  /**
   * When true, a fly-out panel stays open instead of auto-collapsing. Only
   * meaningful in layouts that render the panel as a fly-out.
   */
  pinned?: boolean;
}

/** All panels' state for one layout. */
export type LayoutPanelMap = Record<PanelId, PanelState>;

/**
 * The persisted layout slice in `uiPreferencesStore`.
 *
 * Layout is an **app-level** concern: a single active mode for the whole
 * editor, not keyed per document. (An earlier design kept a `perDoc` map here;
 * it coupled UI prefs to document identity and was removed in the v3
 * migration.) If a document ever needs to *suggest* a layout, that belongs in a
 * separate, isolated metadata payload owned by the document — not in this UI
 * preferences slice — so the access boundary stays clean. A future `mobile`
 * LayoutMode would slot into `LayoutMode` + `LAYOUT_PRESETS` and be selected by
 * the `useBreakpoint` seam rather than stored here.
 */
export interface LayoutState {
  /** The single active layout for the whole app (app-level, not per-doc). */
  defaultMode: LayoutMode;
  /** User customization deltas, scoped per layout so switching is clean. */
  modeOverrides: Record<LayoutMode, Partial<LayoutPanelMap>>;
  /**
   * Opt-in flag for the custom (non-native) window chrome. False by default
   * because native decorations are the safest cross-platform path.
   */
  customChrome: boolean;
  /**
   * How wide the prose reading column may grow. App-level like `defaultMode`.
   *
   * Additive: the store's `merge` spreads `initialLayoutState` first, so state
   * persisted before this field existed hydrates with the default and needs no
   * migration.
   */
  readingWidth: ReadingWidth;
  /**
   * The space beside the text, wherever the editor shows prose (DSK-90).
   * Additive: absent (state saved before it existed) means `normal`.
   */
  proseMargins?: ProseMargins;
  /**
   * The Pages sidebar (the `navigator` panel) moved to the left (DSK-263).
   * Every visibility toggle stored a whole copy of the panel's state, so the
   * old default dock, `right`, sits in the override of anyone who ever turned
   * the sidebar on. Hydration moves that dock to the left once and sets this,
   * so a dock chosen afterwards is kept. Additive: absent means not yet moved.
   */
  pagesSidebarMovedLeft?: boolean;
}

/**
 * Named widths for the prose reading column.
 *
 * Each value maps to a `--reading-measure` override keyed off
 * `[data-reading-width]` in `DocumentEditorPanel.css` — the measure is the only
 * thing a value has to supply, so adding one is a CSS block plus an entry here.
 * That is the extension point for a future page-oriented mode (per-page feel,
 * print/PDF-exact content flow), which would additionally override the gutter
 * and page dimensions rather than change any of this structure.
 */
export type ReadingWidth = 'narrow' | 'normal' | 'wide';

/** Ordered tuple of the reading widths, for settings UI and tests. */
export const READING_WIDTHS: readonly ReadingWidth[] = ['narrow', 'normal', 'wide'] as const;

/** Human-readable labels + one-line rationale for the settings UI. */
export const READING_WIDTH_LABELS: Record<ReadingWidth, string> = {
  narrow: 'Narrow',
  normal: 'Normal',
  wide: 'Wide',
};

export const READING_WIDTH_DESCRIPTIONS: Record<ReadingWidth, string> = {
  narrow: 'Short lines, the easiest to follow. Best for focused drafting.',
  normal: 'A comfortable measure for reading. Best on laptop screens.',
  wide: 'Longer lines with less empty space. Best on large or ultrawide displays.',
};

/**
 * The space beside the text (DSK-90), set as `--prose-margin` by
 * `[data-prose-margins]` in `DocumentEditorPanel.css`. Paper Mode keeps the
 * PDF's own page margins whatever this says.
 */
export type ProseMargins = 'compact' | 'normal' | 'roomy';

/** Ordered tuple of the margin choices, for settings UI and tests. */
export const PROSE_MARGINS: readonly ProseMargins[] = ['compact', 'normal', 'roomy'] as const;

export const PROSE_MARGIN_LABELS: Record<ProseMargins, string> = {
  compact: 'Compact',
  normal: 'Normal',
  roomy: 'Roomy',
};

export const PROSE_MARGIN_DESCRIPTIONS: Record<ProseMargins, string> = {
  compact: 'Text close to the edges. Fits more on a small screen.',
  normal: 'A little space on each side.',
  roomy: 'Generous space on each side, like a printed page.',
};

/** Ordered tuple of all known layouts, useful for selectors and tests. */
export const LAYOUT_MODES: readonly LayoutMode[] = [
  'relaxed',
  'designer',
  'technician',
  'power',
] as const;

/** Ordered tuple of all known panels. */
export const PANEL_IDS: readonly PanelId[] = ['document', 'properties', 'layers', 'navigator'] as const;
