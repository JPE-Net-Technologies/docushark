/**
 * Central command registry for the command palette.
 *
 * Every dispatchable action in the app is registered here with metadata
 * for display, keyboard shortcut hints, and execution.
 */

import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalJustifyCenter,
  Orbit,
  Scaling,
  LayoutDashboard,
  AlignHorizontalSpaceAround,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalJustifyCenter,
  AlignVerticalSpaceAround,
  BookOpen,
  BoxSelect,
  ChevronLeft,
  ChevronRight,
  Circle,
  CirclePlus,
  ClipboardPaste,
  Columns2,
  Keyboard,
  Copy,
  FileDown,
  FileInput,
  FolderOpen,
  Group,
  Hand,
  History,
  Minus,
  MousePointer2,
  Network,
  PanelLeft,
  PanelsTopLeft,
  PencilLine,
  Percent,
  Redo2,
  Save,
  Scan,
  ScanSearch,
  Search,
  Settings,
  Spline,
  Square,
  PenLine,
  SquareDashed,
  SquarePlus,
  StickyNote,
  Trash2,
  Type,
  TypeOutline,
  BookImage,
  Undo2,
  Ungroup,
  Waypoints,
  ZoomIn,
  ZoomOut,
  SlidersHorizontal,
  Layers,
  PaintRoller,
  Pipette,
} from 'lucide-react';

import { useSessionStore, deleteSelected, getSelectedShapes } from '../store/sessionStore';
import { useSettingsStore } from '../store/settingsStore';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore, pushHistory } from '../store/historyStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { isGroup, type RectangleShape } from '../shapes/Shape';
import { orderForNewFrame, titledIfFrame } from '../shapes/frames';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { activeDocReadOnlyReason, isActiveDocReadOnly, isNotLive, getActiveDocumentRecord, readOnlyNotice } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { flushAutoSaveNow, requestSaveNow } from '../store/autoSaveGuard';
import { relaySessionUsable } from '../store/connectionStore';
import { opener } from '../platform/opener';
import { Vec2 } from '../math/Vec2';
import { nanoid } from 'nanoid';
import { alignHorizontal, alignVertical, distribute } from '../shapes/utils/alignment';
import {
  selectConnectedChain,
  canSelectConnectedChain,
  autoLayoutSelection,
  canAutoLayoutSelection,
  radialLayoutSelection,
  canRadialLayoutSelection,
  autoLayoutCanvas,
  canAutoLayoutCanvas,
} from './selectionLayout';
import type { ShortcutCategory } from './KeyboardShortcuts';
import { zoomTo100, zoomToFit } from './canvasZoom';
import { canFitToContent, fitSelectionToContent } from './fitToContent';
import { groupableSelection, groupSelection } from './groupCommands';
import { LAYOUT_LABELS, LAYOUT_PRESETS } from '../ui/layout/modes';
import { LAYOUT_MODES, type LayoutMode } from '../ui/layout/types';
import { canCopyStyle, canPasteStyle, copyStyle, pasteStyle } from './copiedStyle';
import { parseCombo, eventMatchesAny, formatCombo, type KeyScope } from './keybindings';
import { canRenameCurrentPage, navigateActivePage, renameCurrentPage } from './pageNavigation';
import { cycleFocusRegion, focusRegion, isRegionShown } from '../ui/layout/focusRegions';
import { showLayers } from '../ui/layout/showLayers';
import { canInsertInWriting, insertInWriting } from '../ui/insertInWriting';

/**
 * A place a command can be offered to the user.
 *
 * There is deliberately no `'shortcut'` surface: whether a command has a key
 * binding is already answered by `keys`, and a second way to say it would drift
 * from the first.
 */
export type ActionSurface = 'palette' | 'tools' | 'phoneTools' | 'canvasMenu' | 'shareMenu';

/**
 * Extra commands contributed by feature areas, keyed by source id.
 *
 * The registry is engine-level and must not import feature stores — integrations
 * know about entitlement and connected providers, and the engine should not.
 * A feature registers a source at module init and returns whatever is currently
 * available; `buildCommands()` already runs fresh on every read, so a source is
 * free to consult live store state and its commands appear and disappear with
 * it.
 *
 * Keyed rather than appended so registering twice (a dev-server module reload)
 * replaces rather than duplicates.
 */
const commandSources = new Map<string, () => Command[]>();

// id → display shortcut, built on first use. A command's keys never change
// while the app runs; contributed sources reset it when they come and go.
let shortcutCache: Map<string, string> | null = null;

/** Contribute commands from a feature area. Replaces any source with the same id. */
export function registerCommandSource(id: string, source: () => Command[]): void {
  commandSources.set(id, source);
  shortcutCache = null;
}

/** Remove a contributed source (tests, and teardown of an optional feature). */
export function unregisterCommandSource(id: string): void {
  commandSources.delete(id);
  shortcutCache = null;
}

function contributedCommands(): Command[] {
  const out: Command[] = [];
  for (const [id, source] of commandSources) {
    try {
      out.push(...source());
    } catch (e) {
      // A broken contributor must not take out the palette or the toolbar — the
      // core commands are the ones the user cannot work without.
      console.error(`[CommandRegistry] command source "${id}" threw:`, e);
    }
  }
  return out;
}

/**
 * Version history needs a relay-backed document, a usable REST session, and
 * edit access: an older version can hold text removed before a viewer was
 * given access, so the relay refuses viewers (DSK-268). A document that can't
 * go live has its versions in the workspace all the same.
 * Defined once here and consumed by the command below, so the toolbar no longer
 * carries its own copy of the rule.
 */
function versionHistoryAvailable(): boolean {
  const record = getActiveDocumentRecord();
  const readOnly = activeDocReadOnlyReason();
  return (
    (record?.type === 'remote' || record?.type === 'cached') &&
    relaySessionUsable() &&
    (readOnly === null || isNotLive(readOnly))
  );
}

export interface Command {
  /** Unique identifier */
  id: string;
  /** Display label */
  label: string;
  /** Category for grouping */
  category: ShortcutCategory;
  /**
   * Binding spec — the single source of truth for this command's shortcut, e.g.
   * `"Mod+Shift+L"` or `"Delete | Backspace"` (`Mod` = ⌘/Ctrl per platform).
   * The display hint (`shortcut`) is derived from this; don't set both by hand.
   */
  keys?: string;
  /** Where the binding is active / dispatched (default `'global'`). */
  scope?: KeyScope;
  /** For `global` bindings: also fire while an input/contenteditable is focused. Default false. */
  whileTyping?: boolean;
  /**
   * Documented for the shortcut help panel but NOT an executable palette action
   * — dispatched by other machinery (ToolManager, the pan/zoom handler) or pure
   * reference (scroll wheel). Hidden from the command palette; `dispatchKey`
   * never runs it.
   */
  reserved?: boolean;
  /**
   * Keyboard shortcut hint (display only). DERIVED from `keys` at build time —
   * only set directly for a command with no real binding.
   */
  shortcut?: string;
  /** Execute the command. Returns true if handled. */
  execute: () => void;
  /** Optional guard — hide command when it returns false / skip dispatch. */
  canExecute?: () => boolean;
  /**
   * The command changes the open document: its shapes, pages, text, name or
   * details. The registry then runs it only while the read-only gate
   * (`isActiveDocReadOnly`) lets the document be edited, on every surface: the
   * keys, the palette, the Tools grid and the menus all read `canExecute` and
   * `execute` from `getAllCommands`. Selecting, copying and viewing are not
   * edits.
   */
  edits?: boolean;
  /**
   * Glyph for surfaces that show one. The tile system's anatomy opens with an
   * icon chip, so a command without an icon cannot appear in the Tools grid —
   * `toolsActions()` drops it rather than rendering a hole.
   */
  icon?: LucideIcon;
  /**
   * A rendered mark, for anything that is not a Lucide glyph — an integration
   * provider's brand SVG. Satisfies the tile system's icon chip in place of
   * `icon`; surfaces prefer it when both are present.
   */
  iconNode?: ReactNode;
  /**
   * Where this command is offered. Defaults to the palette only, which is what
   * every command did before surfaces existed — opting into `'tools'` is what
   * puts a command in the Tools grid, `'phoneTools'` in that grid on a phone
   * only, for what a desktop has its own button for (DSK-222),
   * `'canvasMenu'` in the menu a right-click on empty canvas opens (DSK-213),
   * and `'shareMenu'` in the top bar's Share menu (DSK-257).
   */
  surfaces?: readonly ActionSurface[];
}

/**
 * Commands recently picked from a list (most recent first): the palette, the
 * Tools grid, the Share menu. The palette shows them under "Recent". A command
 * run by its keys isn't recorded (DSK-299): you know that key already, and
 * Undo or Delete pressed a dozen times would crowd out what you went looking
 * for. Before, opening the palette with Ctrl+K put "Command palette" itself
 * first.
 */
const recentCommandIds: string[] = [];
const MAX_RECENT = 8;

/**
 * Record a command as recently picked.
 */
export function recordRecent(id: string): void {
  const idx = recentCommandIds.indexOf(id);
  if (idx !== -1) recentCommandIds.splice(idx, 1);
  recentCommandIds.unshift(id);
  if (recentCommandIds.length > MAX_RECENT) recentCommandIds.pop();
}

/**
 * Get recently used command IDs.
 */
export function getRecentCommandIds(): readonly string[] {
  return recentCommandIds;
}

// ---------------------------------------------------------------------------
// Helper: update multiple shapes (alignment)
// ---------------------------------------------------------------------------
function updateShapes(updates: Array<{ id: string; updates: Record<string, unknown> }>) {
  const store = useDocumentStore.getState();
  for (const u of updates) {
    store.updateShape(u.id, u.updates);
  }
}

// ---------------------------------------------------------------------------
// Helper: create shape at viewport center
// ---------------------------------------------------------------------------
/**
 * Create a default-sized shape at the viewport center.
 * Used by CommandPalette "Add" commands and ShapePicker click-to-add. Nothing
 * on a document that can't be edited here (the read-only gate).
 */
export function createShapeAtCenter(shapeType: string): void {
  if (isActiveDocReadOnly()) return;
  const handler = shapeRegistry.getHandler(shapeType);
  const { camera } = useSessionStore.getState();
  const id = nanoid();
  // A frame is titled after the page's frames, and goes behind what it lands around (DSK-238).
  const shape = titledIfFrame(handler.create(new Vec2(camera.x, camera.y), id), useDocumentStore.getState().shapes);

  pushHistory(`Create ${shapeType}`);
  useDocumentStore.getState().addShape(shape);
  const { shapes, shapeOrder } = useDocumentStore.getState();
  const order = orderForNewFrame(shapeOrder, shapes, id);
  if (order) useDocumentStore.getState().reorderShapes(order);
  useSessionStore.getState().select([id]);
  useSessionStore.getState().setActiveTool('select');
}

/**
 * Create an icon-only shape at the viewport centre (JP-325 #1).
 *
 * An "icon shape" is a rectangle in `icon-only` display mode — the renderer
 * skips fill/stroke and the icon fills the (square) bounds. This is the same
 * shape the PropertyPanel "display as icon" toggle produces; the toolbar entry
 * just makes it a one-step insert with the chosen icon already set. Nothing on
 * a document that can't be edited here (the read-only gate).
 */
export function createIconShapeAtCenter(iconId: string): void {
  if (isActiveDocReadOnly()) return;
  const handler = shapeRegistry.getHandler('rectangle');
  const { camera } = useSessionStore.getState();
  const id = nanoid();
  const base = handler.create(new Vec2(camera.x, camera.y), id) as RectangleShape;

  const shape: RectangleShape = {
    ...base,
    width: 80,
    height: 80,
    iconId,
    iconDisplayMode: 'icon-only',
  };

  pushHistory('Create icon');
  useDocumentStore.getState().addShape(shape);
  useSessionStore.getState().select([id]);
  useSessionStore.getState().setActiveTool('select');
}

// ---------------------------------------------------------------------------
// All commands
// ---------------------------------------------------------------------------
/** Adding a shape to a canvas nobody can see only looks like nothing happened. */
const canvasOnScreen = () => isRegionShown('canvas');

function buildCommands(): Command[] {
  return [
    // --- Tools (activate draw mode) --- dispatched by ToolManager (scope 'reserved').
    { id: 'tool.select', icon: MousePointer2, label: 'Select tool', category: 'Tools', keys: 'V', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('select') },
    { id: 'tool.rectangle', icon: Square, label: 'Rectangle tool', category: 'Tools', keys: 'R', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('rectangle') },
    { id: 'tool.ellipse', icon: Circle, label: 'Ellipse tool', category: 'Tools', keys: 'O', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('ellipse') },
    { id: 'tool.line', icon: Minus, label: 'Line tool', category: 'Tools', keys: 'L', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('line') },
    { id: 'tool.pen', icon: PenLine, label: 'Pen tool', category: 'Tools', keys: 'P', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('pen') },
    { id: 'tool.text', icon: Type, label: 'Text tool', category: 'Tools', keys: 'T', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('text') },
    { id: 'tool.connector', icon: Spline, label: 'Connector tool', category: 'Tools', keys: 'C', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('connector') },
    { id: 'tool.pan', icon: Hand, label: 'Pan (Hand) tool', category: 'Tools', keys: 'H', scope: 'canvas', reserved: true, execute: () => useSessionStore.getState().setActiveTool('pan') },

    // --- Add shape (instant create at viewport center) ---
    { id: 'add.rectangle', icon: SquarePlus, label: 'Add rectangle', category: 'Editing', edits: true, canExecute: canvasOnScreen, execute: () => createShapeAtCenter('rectangle') },
    { id: 'add.ellipse', icon: CirclePlus, label: 'Add ellipse', category: 'Editing', edits: true, canExecute: canvasOnScreen, execute: () => createShapeAtCenter('ellipse') },
    { id: 'add.text', icon: TypeOutline, label: 'Add text', category: 'Editing', edits: true, canExecute: canvasOnScreen, execute: () => createShapeAtCenter('text') },
    { id: 'add.line', icon: Minus, label: 'Add line', category: 'Editing', edits: true, canExecute: canvasOnScreen, execute: () => createShapeAtCenter('line') },
    { id: 'add.connector', icon: Waypoints, label: 'Add connector', category: 'Editing', edits: true, canExecute: canvasOnScreen, execute: () => createShapeAtCenter('connector') },

    // --- Import ---
    {
      id: 'import.diagram',
      label: 'Import diagram…',
      category: 'File',
      icon: FileInput,
      surfaces: ['palette', 'tools'],
      // The palette can't reach the engine; CanvasContainer opens the picker.
      execute: () => window.dispatchEvent(new CustomEvent('docushark:import-diagram')),
      // JP-370: import writes into the active doc → unavailable view-only, on
      // every surface (the toolbar button is hidden there too).
      edits: true,
    },

    // Version history was previously built inline in the toolbar and existed
    // nowhere else, so the palette could not reach it at all. Defining it here
    // is what makes the Tools grid and the palette the same list.
    {
      id: 'file.versionHistory',
      label: 'Version history',
      category: 'File',
      icon: History,
      surfaces: ['palette', 'tools'],
      execute: () => window.dispatchEvent(new CustomEvent('docushark:open-version-history')),
      canExecute: () => versionHistoryAvailable(),
    },

    // --- Export (PDF) --- the dialog lives in UnifiedToolbar's local state, so
    // the palette opens it by event, mirroring the import bridge above. It's a
    // way to share the document, so it sits with sharing (DSK-257); the rest of
    // that group comes from `src/services/shareActions.ts`.
    {
      id: 'file.exportPdf',
      label: 'Export to PDF…',
      category: 'Share',
      icon: FileDown,
      surfaces: ['palette', 'tools', 'shareMenu'],
      execute: () => window.dispatchEvent(new CustomEvent('docushark:open-pdf-export')),
    },

    // --- Documents surface (JP-218) ---
    {
      id: 'view.documents', icon: FolderOpen,
      label: 'Go to Documents',
      category: 'File',
      keys: 'Mod+Shift+O', scope: 'global', whileTyping: true,
      // The palette can't reach React state; App listens for this event.
      execute: () => window.dispatchEvent(new CustomEvent('docushark:open-documents')),
    },
    {
      id: 'file.save', icon: Save,
      label: 'Save now',
      category: 'File',
      keys: 'Mod+S', scope: 'global', whileTyping: true,
      // Autosave already runs; this saves at once (DSK-203). Deliberately no
      // canExecute: dispatchKey hands the key back to the browser when that is
      // false, and Mod+S would then open "Save page as" over the document.
      execute: () => {
        const readOnly = activeDocReadOnlyReason();
        if (readOnly === null) {
          requestSaveNow();
          return;
        }
        // What was drawn while it opened may still be waiting for the autosave.
        if (isNotLive(readOnly)) flushAutoSaveNow();
        const hasCopy = readOnly === 'content-lost' && !usePersistenceStore.getState().relayDocContentPending;
        useNotificationStore
          .getState()
          .info(`${readOnlyNotice(readOnly)}${hasCopy ? '. The copy on this device is saved.' : ', so there is nothing to save.'}`);
      },
    },

    // --- Page navigation (JP-357, DSK-263) --- steps through every page in
    // print order (writing, then diagrams) from the current one, and opens it
    // in the view it needs. Alt+PgDn/PgUp work in a browser too; Ctrl+PgDn and
    // Ctrl+Tab (literal Ctrl, the cross-platform tab cycle even on macOS) only
    // reach the desktop app, since a browser keeps them for its own tabs.
    // whileTyping so they work while the prose editor is focused.
    {
      id: 'page.next', icon: ChevronRight, label: 'Next page', category: 'Navigation',
      keys: 'Alt+PageDown | Ctrl+PageDown | Ctrl+Tab', scope: 'global', whileTyping: true,
      execute: () => navigateActivePage('next'),
    },
    {
      id: 'page.prev', icon: ChevronLeft, label: 'Previous page', category: 'Navigation',
      keys: 'Alt+PageUp | Ctrl+PageUp | Ctrl+Shift+Tab', scope: 'global', whileTyping: true,
      execute: () => navigateActivePage('prev'),
    },
    {
      // F2 renames the current page (DSK-263): inline on its tab, or in a
      // dialog where the strip isn't showing it. Not in a text field, where
      // F2 is the field's own; a focused tab renames its own page.
      id: 'page.rename', icon: PencilLine, label: 'Rename this page', category: 'Editing', edits: true,
      keys: 'F2', scope: 'global', whileTyping: true,
      canExecute: canRenameCurrentPage,
      execute: renameCurrentPage,
    },

    // --- Editing (canvas scope — active when the canvas owns focus) ---
    {
      id: 'edit.undo', icon: Undo2, label: 'Undo', category: 'Editing', keys: 'Mod+Z', scope: 'canvas',
      surfaces: ['palette', 'canvasMenu'],
      execute: () => { if (useHistoryStore.getState().canUndo()) useHistoryStore.getState().undo(); },
      edits: true,
      canExecute: () => useHistoryStore.getState().canUndo(),
    },
    {
      id: 'edit.redo', icon: Redo2, label: 'Redo', category: 'Editing', keys: 'Mod+Shift+Z | Mod+Y', scope: 'canvas',
      surfaces: ['palette', 'canvasMenu'],
      execute: () => { if (useHistoryStore.getState().canRedo()) useHistoryStore.getState().redo(); },
      edits: true,
      canExecute: () => useHistoryStore.getState().canRedo(),
    },
    { id: 'edit.selectAll', icon: BoxSelect, label: 'Select all', category: 'Editing', keys: 'Mod+A', scope: 'canvas', surfaces: ['palette', 'canvasMenu'], execute: () => useSessionStore.getState().selectAll() },
    {
      id: 'edit.delete', icon: Trash2, label: 'Delete selected', category: 'Editing', keys: 'Delete | Backspace', scope: 'canvas', edits: true,
      execute: () => { pushHistory('Delete shapes'); deleteSelected(); },
      canExecute: () => useSessionStore.getState().hasSelection(),
    },
    { id: 'edit.clearSelection', icon: SquareDashed, label: 'Clear selection', category: 'Editing', keys: 'Escape', scope: 'canvas', execute: () => useSessionStore.getState().clearSelection() },

    // --- Alignment ---
    ...alignmentCommands(),

    // --- Diagram layout (JP-305) ---
    {
      id: 'arrange.selectConnected', icon: Network,
      label: 'Select connected shapes',
      category: 'Editing',
      keys: 'Mod+Shift+A', scope: 'canvas',
      execute: () => selectConnectedChain(),
      canExecute: canSelectConnectedChain,
    },
    {
      id: 'arrange.autoLayoutTB', icon: AlignVerticalJustifyCenter, edits: true,
      label: 'Auto-layout selection (top to bottom)',
      category: 'Editing',
      keys: 'Mod+Shift+L', scope: 'canvas',
      execute: () => autoLayoutSelection('TB'),
      canExecute: canAutoLayoutSelection,
    },
    {
      id: 'arrange.autoLayoutLR', icon: AlignHorizontalJustifyCenter, edits: true,
      label: 'Auto-layout selection (left to right)',
      category: 'Editing',
      execute: () => autoLayoutSelection('LR'),
      canExecute: canAutoLayoutSelection,
    },
    {
      id: 'arrange.fitToContent', icon: Scaling, edits: true,
      label: 'Fit to content',
      category: 'Editing',
      execute: () => fitSelectionToContent(),
      canExecute: canFitToContent,
    },
    {
      id: 'arrange.autoLayoutRadial', icon: Orbit, edits: true,
      label: 'Auto-layout selection (radial)',
      category: 'Editing',
      execute: () => radialLayoutSelection(),
      canExecute: canRadialLayoutSelection,
    },
    // The whole page (DSK-298): also on the empty canvas's right-click menu.
    {
      id: 'arrange.autoLayoutCanvasTB', icon: LayoutDashboard, edits: true,
      label: 'Auto-layout canvas (top to bottom)',
      category: 'Editing',
      surfaces: ['palette', 'canvasMenu'],
      execute: () => autoLayoutCanvas('TB'),
      canExecute: canAutoLayoutCanvas,
    },
    {
      id: 'arrange.autoLayoutCanvasLR', icon: LayoutDashboard, edits: true,
      label: 'Auto-layout canvas (left to right)',
      category: 'Editing',
      surfaces: ['palette', 'canvasMenu'],
      execute: () => autoLayoutCanvas('LR'),
      canExecute: canAutoLayoutCanvas,
    },

    // --- View ---
    { id: 'view.zoomIn', icon: ZoomIn, label: 'Zoom in', category: 'Navigation', keys: 'E', scope: 'canvas', reserved: true, execute: () => {} },
    { id: 'view.zoomOut', icon: ZoomOut, label: 'Zoom out', category: 'Navigation', keys: 'Q', scope: 'canvas', reserved: true, execute: () => {} },
    // Clickable zoom (DSK-211): the canvas's zoom pill runs the same functions.
    { id: 'view.zoomToFit', icon: Scan, label: 'Zoom to fit', category: 'Navigation', surfaces: ['palette', 'canvasMenu'], execute: zoomToFit },
    { id: 'view.zoomTo100', icon: Percent, label: 'Zoom to 100%', category: 'Navigation', surfaces: ['palette', 'canvasMenu'], execute: zoomTo100 },

    // With the selection bar on, a selection no longer opens Properties (DSK-225).
    {
      id: 'view.properties', icon: SlidersHorizontal, label: 'Show properties', category: 'Navigation', surfaces: ['palette'],
      canExecute: () => useSettingsStore.getState().showSelectionBar && useSessionStore.getState().selectedIds.size > 0,
      execute: () => useSessionStore.getState().setPropertiesRequested(true),
    },
    // The Layers tab, or Layers' own panel, or the floating panel (DSK-26):
    // turned on in this layout if it's off. No shortcut, to avoid a clash.
    {
      id: 'view.layers', icon: Layers, label: 'Show layers', category: 'Navigation', surfaces: ['palette'],
      execute: showLayers,
    },

    // Moving focus between the regions (DSK-214). F6 reaches the page in the
    // desktop app and an installed app; in a browser tab the browser keeps it,
    // so the two palette commands reach the surfaces too.
    {
      id: 'view.nextRegion', label: 'Move focus to the next region', category: 'Navigation', keys: 'F6', scope: 'global', whileTyping: true,
      execute: () => cycleFocusRegion(1),
    },
    {
      id: 'view.previousRegion', label: 'Move focus to the previous region', category: 'Navigation', keys: 'Shift+F6', scope: 'global', whileTyping: true,
      execute: () => cycleFocusRegion(-1),
    },
    {
      id: 'view.focusCanvas', label: 'Move focus to the canvas', category: 'Navigation',
      execute: () => { focusRegion('canvas'); },
      canExecute: () => isRegionShown('canvas'),
    },
    {
      id: 'view.focusProse', label: 'Move focus to the text', category: 'Navigation',
      execute: () => { focusRegion('prose'); },
      canExecute: () => isRegionShown('prose'),
    },

    // --- Clipboard + grouping (canvas scope). Copy/paste are engine-coupled
    // (clipboard + spatial index) so they bridge to the engine via an event;
    // group/ungroup are pure store ops and run directly. ---
    {
      id: 'edit.copy', icon: Copy, label: 'Copy', category: 'Editing', keys: 'Mod+C', scope: 'canvas',
      execute: () => window.dispatchEvent(new CustomEvent('docushark:copy-shapes')),
      canExecute: () => useSessionStore.getState().hasSelection(),
    },
    {
      id: 'edit.paste', icon: ClipboardPaste, label: 'Paste', category: 'Editing', keys: 'Mod+V', scope: 'canvas',
      execute: () => window.dispatchEvent(new CustomEvent('docushark:paste-shapes')),
      // The engine guards its paste too.
      edits: true,
    },
    {
      id: 'edit.copyStyle', icon: Pipette, label: 'Copy style', category: 'Editing', keys: 'Mod+Alt+C', scope: 'canvas',
      execute: copyStyle, canExecute: canCopyStyle,
    },
    {
      id: 'edit.pasteStyle', icon: PaintRoller, label: 'Paste style', category: 'Editing', keys: 'Mod+Alt+V', scope: 'canvas', edits: true,
      execute: pasteStyle, canExecute: canPasteStyle,
    },
    {
      id: 'edit.group', icon: Group, label: 'Group selected shapes', category: 'Editing', keys: 'Mod+G', scope: 'canvas', edits: true,
      execute: () => { groupSelection(); },
      canExecute: () => groupableSelection().length >= 2,
    },
    {
      id: 'edit.insertInWriting', icon: BookImage, label: 'Insert in writing', category: 'Editing', scope: 'canvas', edits: true,
      execute: () => { void insertInWriting(); },
      canExecute: canInsertInWriting,
    },
    {
      id: 'edit.ungroup', icon: Ungroup, label: 'Ungroup', category: 'Editing', keys: 'Mod+Shift+G', scope: 'canvas', edits: true,
      execute: () => {
        const ids = useSessionStore.getState().getSelectedIds();
        if (ids.length !== 1) return;
        const shape = useDocumentStore.getState().shapes[ids[0]!];
        if (!shape || !isGroup(shape)) return;
        pushHistory('Ungroup shapes');
        const childIds = [...shape.childIds];
        useDocumentStore.getState().ungroupShape(shape.id);
        useSessionStore.getState().select(childIds);
      },
    },

    // --- View / app (global scope) ---
    {
      id: 'view.toggleWhiteboard', label: 'Whiteboard', category: 'View', keys: 'Mod+I', scope: 'global',
      icon: StickyNote,
      surfaces: ['palette', 'tools'],
      execute: () => useWhiteboardStore.getState().toggleVisibility(),
    },
    {
      id: 'view.commandPalette', icon: Search, label: 'Command palette', category: 'View', keys: 'Mod+K', scope: 'global', whileTyping: true,
      // On no surface: in the palette it would only close the palette.
      surfaces: [],
      execute: () => window.dispatchEvent(new CustomEvent('docushark:toggle-command-palette')),
    },
    {
      // Shape search; suppressed while typing so the prose find (Ctrl+F in the
      // editor) wins when the editor is focused.
      id: 'view.searchShapes', icon: ScanSearch, label: 'Search shapes', category: 'View', keys: 'Mod+F', scope: 'global',
      execute: () => window.dispatchEvent(new CustomEvent('docushark:toggle-search')),
    },
    {
      id: 'view.docs', icon: BookOpen, label: 'Open documentation', category: 'View', keys: 'F1', scope: 'global', whileTyping: true,
      surfaces: ['palette', 'phoneTools'],
      execute: () => { void opener.openDocs(); },
    },
    {
      // The top bar opens Settings with its own button; a phone's bar has no
      // room for it, so Tools carries it there (DSK-276), and the palette too.
      id: 'app.settings', icon: Settings, label: 'Settings', category: 'View',
      surfaces: ['palette', 'phoneTools'],
      execute: () => window.dispatchEvent(new CustomEvent('docushark:open-settings')),
    },
    {
      // A phone's stand-in for the layout chip (DSK-276): the same choice, as a
      // sheet. The four "Switch to … layout" commands serve the palette.
      id: 'view.layoutMenu', icon: PanelsTopLeft, label: 'Layout…', category: 'View',
      surfaces: ['phoneTools'],
      execute: () => window.dispatchEvent(new CustomEvent('docushark:open-layout-menu')),
    },

    // --- Reference-only rows for the help panel (dispatched by other machinery
    // or pure reference; hidden from the palette). ---
    // W, A, S and D pan the canvas (the engine's pan keys); a plain scroll pans too.
    { id: 'ref.pan', label: 'Pan canvas (W, A, S, D, or scroll)', category: 'Navigation', keys: 'W | A | S | D', scope: 'canvas', reserved: true, execute: () => {} },
    { id: 'ref.nudge', label: 'Nudge shapes / pan', category: 'Navigation', keys: 'ArrowUp', scope: 'canvas', reserved: true, execute: () => {} },
    // Ctrl/⌘ with the wheel zooms at the pointer; the wheel alone pans.
    { id: 'ref.scroll', label: 'Zoom at the pointer', category: 'Navigation', shortcut: formatCombo('Mod+Scroll'), reserved: true, execute: () => {} },

    // The shortcuts overlay (DSK-22): `?` where it needs Shift, which is most
    // layouts; the slash key with Shift for a US layout's code. Not while typing.
    {
      id: 'view.shortcuts', icon: Keyboard, label: 'Keyboard shortcuts', category: 'View',
      keys: 'Shift+? | Shift+/', scope: 'global',
      execute: () => window.dispatchEvent(new CustomEvent('docushark:toggle-shortcuts')),
    },

    // --- Layouts ---
    ...layoutCommands(),
    {
      id: 'view.cycleRelaxedFocus', icon: Columns2,
      label: 'Cycle write / split / canvas focus',
      category: 'View',
      keys: 'Mod+Shift+\\', scope: 'global', whileTyping: true,
      execute: () => useSessionStore.getState().cycleRelaxedFocus(),
      // Focus only applies to the writing-first Relaxed layout.
      canExecute: () => useUIPreferencesStore.getState().layout.defaultMode === 'relaxed',
    },
    {
      // The Pages sidebar (DSK-263); its id keeps the panel's stored name.
      id: 'view.toggleNavigator', icon: PanelLeft,
      label: 'Show or hide the Pages sidebar',
      category: 'View',
      scope: 'global',
      // No default binding — Mod+Shift+1..4 belong to layouts; the palette (and
      // the panel-chrome menu / Settings → Layout) are the affordances (JP-475).
      execute: () => {
        const prefs = useUIPreferencesStore.getState();
        const mode = prefs.layout.defaultMode;
        const visible =
          prefs.layout.modeOverrides[mode]?.navigator?.visible ??
          LAYOUT_PRESETS[mode].navigator.visible;
        prefs.setPanelVisibleFor(mode, 'navigator', !visible);
      },
    },
  ];
}

/**
 * The command catalogue — the single source of truth for shortcuts. The display
 * hint (`shortcut`) is DERIVED here from each command's `keys` spec, so the
 * palette + help panel can never drift from the real binding.
 */
export function getAllCommands(): Command[] {
  return [...buildCommands(), ...contributedCommands()].map((c) => {
    const gated = gateEdits(c);
    return gated.keys ? { ...gated, shortcut: formatCombo(gated.keys) } : gated;
  });
}

/**
 * An editing command runs only on a document this person can edit here: the
 * read-only gate, applied once for every surface. Both halves are gated, so a
 * surface that runs a command without asking `canExecute` still edits nothing.
 */
function gateEdits(c: Command): Command {
  if (!c.edits) return c;
  const { canExecute, execute } = c;
  return {
    ...c,
    canExecute: () => !isActiveDocReadOnly() && (canExecute ? canExecute() : true),
    execute: () => {
      if (!isActiveDocReadOnly()) execute();
    },
  };
}

/**
 * One command's shortcut as the user should read it ("Ctrl+Shift+O" on Linux
 * and Windows, "⇧⌘O" on macOS), from the keys the command is actually bound
 * to; undefined when it has none (DSK-198). Every surface that names a
 * shortcut — tiles, tooltips, menus, hints — asks here, so none can hard-code
 * one platform's spelling or drift from the real binding.
 */
export function commandShortcut(id: string): string | undefined {
  if (!shortcutCache) {
    shortcutCache = new Map();
    for (const c of getAllCommands()) {
      if (c.shortcut) shortcutCache.set(c.id, c.shortcut);
    }
  }
  return shortcutCache.get(id);
}

/** True when `c` is offered on `surface` (absent `surfaces` = palette only). */
export function isOnSurface(c: Command, surface: ActionSurface): boolean {
  return (c.surfaces ?? ['palette']).includes(surface);
}

/**
 * Commands for the Tools grid: opted in, currently available, and carrying an
 * icon (the tile anatomy needs one). This is the single list the Tools surface
 * renders — it does not maintain its own copy of what the app can do, which is
 * how the toolbar and the palette came to describe the same four actions with
 * different labels and two different paths into the PDF dialog.
 */
export function getToolsActions(phone = false): Command[] {
  return getAllCommands().filter(
    (c) =>
      !c.reserved &&
      // The tile anatomy opens with a chip, so an action with neither a glyph
      // nor a mark cannot render — drop it rather than leave a hole.
      (c.icon || c.iconNode) &&
      (isOnSurface(c, 'tools') || (phone && isOnSurface(c, 'phoneTools'))) &&
      (!c.canExecute || c.canExecute()),
  );
}

/**
 * Commands for the menu a right-click on empty canvas opens (DSK-213), in
 * catalogue order. The menu shows each one's label and shortcut and greys out
 * those that can't run now (`canExecute`), so it stays in step with the
 * palette and the keyboard.
 */
export function getCanvasMenuCommands(): Command[] {
  return getAllCommands().filter((c) => !c.reserved && isOnSurface(c, 'canvasMenu'));
}

/**
 * Commands for the top bar's Share menu (DSK-257), in catalogue order. Like the
 * canvas menu, it lists them all and greys out those that can't run now, so
 * sharing stays visible where it isn't possible yet, with the reason beside it.
 */
export function getShareMenuCommands(): Command[] {
  return getAllCommands().filter((c) => !c.reserved && isOnSurface(c, 'shareMenu'));
}

/** Commands the user can run from the palette (executable, non-reserved). */
export function getPaletteCommands(): Command[] {
  return getAllCommands().filter((c) => !c.reserved && isOnSurface(c, 'palette'));
}

/**
 * Dispatch a keyboard event against the registry for a given scope. Returns true
 * if a command matched and ran. `reserved` commands are never dispatched here
 * (their keys are owned by ToolManager / the pan handler / prose). For `global`
 * scope, bindings without `whileTyping` are skipped while an input/textarea/
 * contenteditable is focused.
 */
export function dispatchKey(event: KeyboardEvent, scope: KeyScope): boolean {
  const typing = isTypingContext();
  for (const cmd of getAllCommands()) {
    if (cmd.reserved || !cmd.keys || (cmd.scope ?? 'global') !== scope) continue;
    if (scope === 'global' && typing && !cmd.whileTyping) continue;
    if (!eventMatchesAny(event, parseCombo(cmd.keys))) continue;
    if (cmd.canExecute && !cmd.canExecute()) continue;
    event.preventDefault();
    cmd.execute();
    return true;
  }
  return false;
}

function isTypingContext(): boolean {
  const el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable === true;
}

/**
 * Dev/test guardrail: return any two bindings that collide on the same combo +
 * scope. Reserved entries participate (a real binding must not shadow a reserved
 * one in the same scope); cross-scope duplicates (e.g. Mod+F global vs prose)
 * are allowed.
 */
export function findShortcutConflicts(): Array<{ a: string; b: string; combo: string }> {
  const seen = new Map<string, string>();
  const conflicts: Array<{ a: string; b: string; combo: string }> = [];
  for (const cmd of getAllCommands()) {
    if (!cmd.keys) continue;
    const scope = cmd.scope ?? 'global';
    for (const combo of parseCombo(cmd.keys)) {
      const sig = `${scope}::${combo.ctrl}${combo.meta}${combo.shift}${combo.alt}:${combo.key}`;
      const prev = seen.get(sig);
      if (prev) conflicts.push({ a: prev, b: cmd.id, combo: formatCombo(cmd.keys) });
      else seen.set(sig, cmd.id);
    }
  }
  return conflicts;
}

function layoutCommands(): Command[] {
  return LAYOUT_MODES.map((mode, idx) => ({
    id: `view.layout.${mode}`,
    label: `Switch to ${LAYOUT_LABELS[mode]} layout`,
    category: 'View' as const,
    keys: `Mod+Shift+${idx + 1}`,
    scope: 'global' as const,
    whileTyping: true,
    execute: () => applyLayoutMode(mode),
  }));
}

/**
 * Apply a layout. Layout is app-level (a single active mode for the whole
 * editor), so this just sets the active mode.
 */
export function applyLayoutMode(mode: LayoutMode): void {
  useUIPreferencesStore.getState().setDefaultLayout(mode);
}

function alignmentCommands(): Command[] {
  const guard = () => getSelectedShapes().length >= 2;
  const distGuard = () => getSelectedShapes().length >= 3;

  return [
    { id: 'align.left', icon: AlignStartVertical, label: 'Align left', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignHorizontal(getSelectedShapes(), 'left'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.centerH', icon: AlignCenterVertical, label: 'Align center (horizontal)', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignHorizontal(getSelectedShapes(), 'center'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.right', icon: AlignEndVertical, label: 'Align right', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignHorizontal(getSelectedShapes(), 'right'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.top', icon: AlignStartHorizontal, label: 'Align top', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignVertical(getSelectedShapes(), 'top'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.centerV', icon: AlignCenterHorizontal, label: 'Align middle (vertical)', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignVertical(getSelectedShapes(), 'middle'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.bottom', icon: AlignEndHorizontal, label: 'Align bottom', category: 'Editing', edits: true, execute: () => { pushHistory('Align shapes'); const u = alignVertical(getSelectedShapes(), 'bottom'); if (u.length) updateShapes(u); }, canExecute: guard },
    { id: 'align.distributeH', icon: AlignHorizontalSpaceAround, label: 'Distribute horizontally', category: 'Editing', edits: true, execute: () => { pushHistory('Distribute shapes'); const u = distribute(getSelectedShapes(), 'horizontal'); if (u.length) updateShapes(u); }, canExecute: distGuard },
    { id: 'align.distributeV', icon: AlignVerticalSpaceAround, label: 'Distribute vertically', category: 'Editing', edits: true, execute: () => { pushHistory('Distribute shapes'); const u = distribute(getSelectedShapes(), 'vertical'); if (u.length) updateShapes(u); }, canExecute: distGuard },
  ];
}

/**
 * Simple fuzzy match — checks if all characters in the query appear in order.
 */
export function fuzzyMatch(query: string, text: string): { match: boolean; score: number } {
  const q = query.toLowerCase();
  const t = text.toLowerCase();

  if (q.length === 0) return { match: true, score: 0 };

  // Prefer substring match
  const substringIdx = t.indexOf(q);
  if (substringIdx !== -1) {
    // Bonus for match at start
    return { match: true, score: substringIdx === 0 ? 100 : 80 };
  }

  // Fall back to subsequence
  let qi = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      // Bonus for consecutive matches
      score += 10;
    }
  }

  if (qi === q.length) {
    return { match: true, score };
  }
  return { match: false, score: 0 };
}
