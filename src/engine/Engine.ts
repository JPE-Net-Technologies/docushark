import { applyDefaultStyleProfile } from '../store/defaultStyleProfile';
import { Camera } from './Camera';
import { Renderer } from './Renderer';
import { InputHandler, NormalizedPointerEvent } from './InputHandler';
import { SpatialIndex } from './SpatialIndex';
import { HitTester } from './HitTester';
import { ToolManager } from './ToolManager';
import { ToolContext } from './tools/Tool';
import { PanTool } from './tools/PanTool';
import { SelectTool } from './tools/SelectTool';
import { RectangleTool } from './tools/RectangleTool';
import { EllipseTool } from './tools/EllipseTool';
import { LineTool } from './tools/LineTool';
import { PenTool } from './tools/PenTool';
import { TextTool } from './tools/TextTool';
import { ConnectorTool } from './tools/ConnectorTool';
import { LibraryShapeTool } from './tools/LibraryShapeTool';
import { CustomShapeTool } from './tools/CustomShapeTool';
import { Vec2 } from '../math/Vec2';
import { Shape, isConnector, isGroup, ConnectorShape } from '../shapes/Shape';
import { withFrameContents } from '../shapes/frames';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { translateShape } from '../shapes/utils/transforms';
import { updateConnectorEndpoints } from '../shapes/Connector';
import { calculateConnectorWaypoints } from './OrthogonalRouter';
import { collectChangedShapes, isConnectorAffected } from './connectorReroute';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useSessionStore, ToolType } from '../store/sessionStore';
import { markHistory, pushHistory, rollbackHistory } from '../store/historyStore';
import { dispatchKey } from './CommandRegistry';
import { useShapeLibraryStore } from '../store/shapeLibraryStore';
import { useCustomShapeLibraryStore } from '../store/customShapeLibraryStore';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { trackAgentSeen } from './trackAgentSeen';
import { dropProvenance } from '../shapes/provenance';
import { nanoid } from 'nanoid';

// Import shape handlers to register them
import '../shapes/Rectangle';
import '../shapes/Ellipse';
import '../shapes/Line';
import '../shapes/Text';
import '../shapes/Connector';
import '../shapes/Group';
import '../shapes/FileShape';

// Clipboard for copy/paste (module-level to persist across operations)
let clipboard: Shape[] = [];

/** How far a paste lands from the shapes it copies, so it shows as new. */
const PASTE_OFFSET = 20;

/** Whether the canvas has copied shapes to paste. */
export function hasCanvasClipboard(): boolean {
  return clipboard.length > 0;
}

/**
 * Paste the canvas clipboard centred on `at`, a world point (the canvas
 * menu's "Paste here", DSK-213): the `edit.paste` event, with a place to land.
 */
export function requestPasteAt(at: { x: number; y: number }): void {
  window.dispatchEvent(new CustomEvent('docushark:paste-shapes', { detail: { at } }));
}

/**
 * A pasted copy, with its references pointed at the other copies (DSK-218): a
 * group's children are their copies, and a connector stays attached only to
 * shapes that were copied with it; an end attached to anything else comes
 * loose where it was, rather than stretch back to the original.
 */
function retargetCopy(shape: Shape, newIds: Map<string, string>): Shape {
  // A person's copy, so not an agent's change (DSK-14).
  const copy = dropProvenance({ ...shape, id: newIds.get(shape.id)! } as Shape);
  if (isGroup(copy)) {
    copy.childIds = copy.childIds.map((id) => newIds.get(id)).filter((id): id is string => id !== undefined);
  }
  if (isConnector(copy)) {
    copy.startShapeId = copy.startShapeId ? newIds.get(copy.startShapeId) ?? null : null;
    copy.endShapeId = copy.endShapeId ? newIds.get(copy.endShapeId) ?? null : null;
  }
  return copy;
}

/** How far to move `shapes` so the centre of their bounds lands on `at`. */
function offsetToCentre(shapes: Shape[], at: { x: number; y: number }): Vec2 {
  const bounds = shapes
    .map((shape) => shapeRegistry.getHandler(shape.type).getBounds(shape))
    .reduce((all, box) => all.union(box));
  return new Vec2(at.x - (bounds.minX + bounds.maxX) / 2, at.y - (bounds.minY + bounds.maxY) / 2);
}

/**
 * Configuration options for the Engine.
 */
export interface EngineOptions {
  /** Whether to show the background grid */
  showGrid?: boolean;
  /** Whether to show the FPS counter */
  showFps?: boolean;
  /** Initial tool type */
  initialTool?: ToolType;
}

const DEFAULT_OPTIONS: Required<EngineOptions> = {
  showGrid: true,
  showFps: false,
  initialTool: 'select',
};

/** Pan speed in world units per frame */
const PAN_SPEED = 10;

/** Nudge speed for translating shapes (world units) */
const NUDGE_AMOUNT = 10;

/** Zoom speed per frame (multiplier) */
const ZOOM_SPEED = 0.02;

/** JP-307: fraction of the pending wheel-pan applied per frame (exponential
 * ease-out). Higher = snappier, lower = smoother/floatier. Smooths a chunky
 * mouse wheel; a trackpad's small deltas are consumed in ~a frame either way. */
const WHEEL_PAN_SMOOTH = 0.3;

/** Keys that trigger panning (WASD only - arrow keys nudge shapes when selected) */
const PAN_KEYS = new Set([
  'w', 'W', 'a', 'A', 's', 'S', 'd', 'D',
]);

/** Arrow keys for nudging shapes or panning if no selection */
const ARROW_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
]);

/** Keys that trigger zooming */
const ZOOM_KEYS = new Set(['q', 'Q', 'e', 'E']);

/**
 * Compare two waypoint arrays for equality.
 */
function areWaypointsEqual(
  a: Array<{ x: number; y: number }> | undefined,
  b: Array<{ x: number; y: number }> | undefined
): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]!.x - b[i]!.x) > 0.001 || Math.abs(a[i]!.y - b[i]!.y) > 0.001) {
      return false;
    }
  }

  return true;
}

/**
 * Main engine class that coordinates all components.
 *
 * The Engine:
 * - Initializes and owns all core components (Camera, Renderer, InputHandler, etc.)
 * - Wires up event handlers between components
 * - Subscribes to store changes and updates renderer
 * - Provides the ToolContext for tools to interact with the system
 * - Manages the application lifecycle
 *
 * Usage:
 * ```typescript
 * const engine = new Engine(canvas, {
 *   showGrid: true,
 *   showFps: true,
 *   initialTool: 'select',
 * });
 *
 * // Engine auto-registers default tools and subscribes to stores
 *
 * // Set canvas size on resize
 * engine.resize(width, height);
 *
 * // Clean up
 * engine.destroy();
 * ```
 */
export class Engine {
  // Core components
  readonly camera: Camera;
  readonly renderer: Renderer;
  readonly inputHandler: InputHandler;
  readonly spatialIndex: SpatialIndex;
  readonly hitTester: HitTester;
  readonly toolManager: ToolManager;
  /**
   * JP-370: read-only mode, set from the read-only gate (`useActiveDocReadOnly`,
   * by CanvasContainer). Forces the 'pan' tool and blocks switching to any
   * other, so pointer input can pan/zoom but never create/move/delete. Select
   * all still selects, so the keys can't lean on an empty selection: the arrow
   * keys pan instead of nudging, paste is refused here, and the registry gates
   * every command that edits. The relay is the real guard; this is the UX layer.
   */
  private isReadOnly = false;
  /** Tool to restore when leaving read-only. */
  private toolBeforeReadOnly: ToolType = 'select';

  // State
  private canvas: HTMLCanvasElement;
  private options: Required<EngineOptions>;
  private destroyed = false;

  // Store unsubscribe functions
  private unsubscribeDocument: (() => void) | null = null;
  private unsubscribeSession: (() => void) | null = null;
  private unsubscribeAgentSeen: (() => void) | null = null;
  private stopTrackingAgentSeen: (() => void) | null = null;

  // Track previous shapes for incremental spatial index updates
  private previousShapes: Record<string, Shape> = {};
  private previousShapeOrder: string[] = [];

  // Keyboard panning state
  private activePanKeys: Set<string> = new Set();
  private panAnimationId: number | null = null;
  // JP-307 Slice 2: eased wheel/Ctrl-scroll zoom settles toward the camera's
  // target zoom around this focal screen point; null when no zoom is settling.
  private zoomFocalPoint: Vec2 | null = null;
  // JP-307 Slice 2: keyboard Q/E zoom acceleration ramp (frames the key's held).
  private zoomHoldFrames = 0;
  // JP-307: accumulated wheel/scroll pan delta (screen space) still to be eased
  // out by the rAF loop, so a chunky mouse wheel pans smoothly.
  private pendingPanX = 0;
  private pendingPanY = 0;

  // Clipboard shortcuts are registry commands (canvas scope) that bridge to the
  // engine via these events — they need the engine clipboard + spatial index.
  private boundCopy: () => void;
  private boundPaste: (event: Event) => void;

  constructor(canvas: HTMLCanvasElement, options?: EngineOptions) {
    this.canvas = canvas;
    this.options = { ...DEFAULT_OPTIONS, ...options };

    // Initialize camera
    this.camera = new Camera();

    // Initialize renderer
    this.renderer = new Renderer(canvas, this.camera, {
      showGrid: this.options.showGrid,
      showFps: this.options.showFps,
    });

    // Initialize spatial index and hit tester
    this.spatialIndex = new SpatialIndex();
    this.hitTester = new HitTester(this.spatialIndex);

    // Create tool context
    const toolContext = this.createToolContext();

    // Initialize tool manager
    this.toolManager = new ToolManager(toolContext);

    // Register default tools
    this.registerDefaultTools();

    // Initialize input handler
    this.inputHandler = new InputHandler(
      canvas,
      this.camera,
      (event) => this.handlePointerEvent(event),
      (event) => this.handleKeyEvent(event),
      (event, screenPoint, _worldPoint) => this.handleWheel(event, screenPoint),
      (clientX, clientY) => this.handleLongPress(clientX, clientY),
      // Read at each press, so a change in Settings applies to the next touch.
      { twoFingerWait: () => useSettingsStore.getState().twoFingerWaitMs }
    );

    // Subscribe to stores
    this.subscribeToStores();
    // Every drawn frame tells the session store where the camera is.
    this.renderer.setFrameStartCallback(() => this.syncCameraToStore());

    // Set initial tool
    this.toolManager.setActiveTool(this.options.initialTool);

    // Clipboard commands (registry, canvas scope) bridge to the engine here.
    this.boundCopy = () => this.copySelection();
    this.boundPaste = (event) =>
      this.pasteClipboard((event as CustomEvent<{ at?: { x: number; y: number } } | null>).detail?.at);
    window.addEventListener('docushark:copy-shapes', this.boundCopy);
    window.addEventListener('docushark:paste-shapes', this.boundPaste);

    // Initial render
    this.syncFromStores();
    this.renderer.requestRender();
  }

  /**
   * Resize the canvas and update camera viewport.
   * @param width - CSS pixel width
   * @param height - CSS pixel height
   */
  resize(width: number, height: number): void {
    // Update camera viewport
    this.camera.setViewport(width, height);

    // Update canvas size (handling DPI)
    const dpi = window.devicePixelRatio || 1;
    this.canvas.width = width * dpi;
    this.canvas.height = height * dpi;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;

    // Update renderer DPI
    this.renderer.setDpi(dpi);

    // Request render
    this.renderer.requestRender();
  }

  /**
   * Set the active tool.
   */
  setActiveTool(type: ToolType): void {
    // JP-370: read-only docs are pan-only — ignore any switch to a mutating tool.
    if (this.isReadOnly && type !== 'pan') return;
    // Handle dynamic custom shape tools
    this.ensureCustomShapeToolRegistered(type);
    this.toolManager.setActiveTool(type);
    useSessionStore.getState().setActiveTool(type);
  }

  /**
   * JP-370: toggle read-only (the active doc is view-only for this user). In
   * read-only the canvas is forced to the 'pan' tool and tool switches are
   * blocked, so no pointer/keyboard interaction can mutate the document.
   */
  setReadOnly(readOnly: boolean): void {
    if (readOnly === this.isReadOnly) return;
    // A read-only selection is drawn without resize and rotation handles.
    this.renderer.setHandlesVisible(!readOnly);
    this.renderer.requestRender();
    if (readOnly) {
      this.toolBeforeReadOnly = this.toolManager.getActiveToolType() ?? 'select';
      this.isReadOnly = true;
      // Force pan directly (the public setActiveTool now blocks non-pan).
      this.toolManager.setActiveTool('pan');
      const session = useSessionStore.getState();
      session.setActiveTool('pan');
      // JP-370: drop the selection, and end any in-flight text edit so a
      // mid-edit demotion can't leave an editable box open. (Select all can
      // select again: the edits it could lead to are gated where they run.)
      session.clearSelection();
      session.stopTextEdit();
    } else {
      this.isReadOnly = false;
      this.setActiveTool(this.toolBeforeReadOnly);
    }
  }

  /**
   * Ensure a custom shape tool is registered if the type starts with 'custom-shape:'.
   * Returns true if the tool is ready (either already registered or successfully created).
   */
  private ensureCustomShapeToolRegistered(type: ToolType): boolean {
    // Only handle custom shape tool types
    if (!type.startsWith('custom-shape:')) {
      return true;
    }

    // Check if already registered
    if (this.toolManager.hasToolRegistered(type)) {
      return true;
    }

    // Extract item ID from tool type
    const itemId = type.slice('custom-shape:'.length);
    if (!itemId) {
      console.error('Invalid custom shape tool type:', type);
      return false;
    }

    // Get item from custom shape library store
    const store = useCustomShapeLibraryStore.getState();
    const item = store.itemsCache[itemId];

    if (!item) {
      console.error('Custom shape item not found:', itemId);
      return false;
    }

    // Create and register the tool
    const tool = new CustomShapeTool(item.id, item.name);
    this.toolManager.register(tool);
    return true;
  }

  /**
   * Get the active tool type.
   */
  getActiveTool(): ToolType | null {
    return this.toolManager.getActiveToolType();
  }

  /**
   * Force a render on the next animation frame. (The frame tells the session
   * store where the camera is; see `syncCameraToStore`.)
   */
  requestRender(): void {
    this.renderer.requestRender();
  }

  /**
   * Tell the session store where the engine's camera is, at the start of every
   * drawn frame (DSK-212). The wheel, the Pan tool, the keys and an import's
   * zoom to fit all move the engine's camera directly; syncing per frame keeps
   * the store (and the zoom pill, the minimap and collaborators' cursors, which
   * read it) in step with what's on screen, however the camera moved.
   */
  private syncCameraToStore(): void {
    const store = useSessionStore.getState();
    const cam = this.camera;
    if (store.camera.x !== cam.x || store.camera.y !== cam.y || store.camera.zoom !== cam.zoom) {
      store.setCamera({ x: cam.x, y: cam.y, zoom: cam.zoom });
    }
  }

  /**
   * Clean up the engine and all components.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    // Stop keyboard pan animation
    if (this.panAnimationId !== null) {
      cancelAnimationFrame(this.panAnimationId);
      this.panAnimationId = null;
    }
    this.activePanKeys.clear();

    // Remove clipboard bridge listeners
    window.removeEventListener('docushark:copy-shapes', this.boundCopy);
    window.removeEventListener('docushark:paste-shapes', this.boundPaste);

    // Unsubscribe from stores
    this.unsubscribeDocument?.();
    this.unsubscribeSession?.();
    this.unsubscribeAgentSeen?.();
    this.stopTrackingAgentSeen?.();

    // Destroy components
    this.toolManager.destroy();
    this.inputHandler.destroy();
    this.renderer.destroy();
  }

  // Private methods

  /**
   * Create the tool context that provides tools access to engine components.
   */
  private createToolContext(): ToolContext {
    const documentStore = useDocumentStore;
    const sessionStore = useSessionStore;

    return {
      camera: this.camera,
      renderer: this.renderer,
      hitTester: this.hitTester,
      spatialIndex: this.spatialIndex,

      // Store accessors
      getShapes: () => documentStore.getState().shapes,
      getShapeOrder: () => documentStore.getState().shapeOrder,
      getSelectedIds: () => sessionStore.getState().getSelectedIds(),
      getSelectedShapes: () => {
        const selectedIds = sessionStore.getState().getSelectedIds();
        const shapes = documentStore.getState().shapes;
        return selectedIds
          .map((id) => shapes[id])
          .filter((s): s is Shape => s !== undefined);
      },

      // Store mutations
      select: (ids) => sessionStore.getState().select(ids),
      addToSelection: (ids) => sessionStore.getState().addToSelection(ids),
      removeFromSelection: (ids) => sessionStore.getState().removeFromSelection(ids),
      clearSelection: () => sessionStore.getState().clearSelection(),
      // Tool-drawn shapes pick up the configured default style profile
      // (JP-301). This is the seam every drawing tool routes through, which is
      // why the setting is applied here rather than in each tool — and why
      // paste/import, which call `documentStore.addShape` directly, are
      // correctly unaffected: adopting someone else's shape should preserve
      // how it looked, not restyle it.
      addShape: (shape) => documentStore.getState().addShape(applyDefaultStyleProfile(shape)),
      reorderShapes: (order) => documentStore.getState().reorderShapes(order),
      updateShape: (id, updates) => documentStore.getState().updateShape(id, updates),
      updateShapes: (updates) => documentStore.getState().updateShapes(updates),
      replaceShape: (shape) => documentStore.getState().replaceShape(shape),
      deleteShape: (id) => documentStore.getState().deleteShape(id),
      deleteShapes: (ids) => documentStore.getState().deleteShapes(ids),

      // UI state
      setCursor: (cursor) => {
        sessionStore.getState().setCursor(cursor);
        this.canvas.style.cursor = cursor;
      },
      setIsInteracting: (isInteracting) =>
        sessionStore.getState().setIsInteracting(isInteracting),
      // Through the engine's own switch, so a read-only canvas stays on Pan
      // here too: the tool keys switch tools through this context.
      setActiveTool: (tool) => this.setActiveTool(tool),
      startTextEdit: (id) => {
        sessionStore.getState().startTextEdit(id);
      },
      openFileViewer: (id) => {
        sessionStore.getState().openFileViewer(id);
      },

      // Snapping
      getSnapSettings: () => sessionStore.getState().snapSettings,
      setSnapGuides: (guides) => sessionStore.getState().setSnapGuides(guides),
      clearSnapGuides: () => sessionStore.getState().clearSnapGuides(),

      // Rendering
      requestRender: () => this.renderer.requestRender(),

      // History
      pushHistory: (description) => pushHistory(description),
      markHistory: () => markHistory(),
      rollbackHistory: (mark) => rollbackHistory(mark),
    };
  }

  /**
   * Register the default tools.
   */
  private registerDefaultTools(): void {
    // Core tools
    this.toolManager.register(new SelectTool());
    this.toolManager.register(new PanTool());
    this.toolManager.register(new RectangleTool());
    this.toolManager.register(new EllipseTool());
    this.toolManager.register(new LineTool());
    this.toolManager.register(new PenTool());
    this.toolManager.register(new TextTool());
    this.toolManager.register(new ConnectorTool());

    // Initialize shape library and register library shape tools
    useShapeLibraryStore.getState().initialize();

    // Re-fetch state after initialization to get updated registeredDefinitions
    // (Zustand creates a new state object on update, so we need a fresh reference)
    const { registeredDefinitions } = useShapeLibraryStore.getState();

    // Register a tool for each library shape
    for (const definition of registeredDefinitions) {
      this.toolManager.register(new LibraryShapeTool(definition));
    }
  }

  /**
   * Subscribe to document and session store changes.
   */
  private subscribeToStores(): void {
    // Subscribe to document store
    this.unsubscribeDocument = useDocumentStore.subscribe((state) => {
      // Update connector endpoints when shapes move
      this.updateConnectors(state.shapes);

      // Update renderer with new shape data
      this.renderer.setShapes(state.shapes, state.shapeOrder);

      // Incremental spatial index update
      this.updateSpatialIndexIncremental(this.previousShapes, this.previousShapeOrder, state.shapes, state.shapeOrder);
      this.previousShapes = state.shapes;
      this.previousShapeOrder = state.shapeOrder;

      // Request render
      this.renderer.requestRender();
    });

    // Subscribe to session store
    let previousTool = useSessionStore.getState().activeTool;
    let previousCamera = useSessionStore.getState().camera;
    this.unsubscribeSession = useSessionStore.subscribe((state) => {
      // Sync tool changes from sessionStore to toolManager
      if (state.activeTool !== previousTool) {
        previousTool = state.activeTool;
        // JP-370: in read-only, the canvas stays pan-only — ignore tool changes
        // driven through sessionStore (e.g. a toolbar click) too.
        const blockedByReadOnly = this.isReadOnly && state.activeTool !== 'pan';
        // Only update if different from current tool manager state
        if (!blockedByReadOnly && this.toolManager.getActiveToolType() !== state.activeTool) {
          // Handle dynamic custom shape tools
          this.ensureCustomShapeToolRegistered(state.activeTool);
          this.toolManager.setActiveTool(state.activeTool);
        }
      }

      // Sync camera changes from sessionStore to Engine camera. Only a change
      // to the store's camera counts: an unrelated change mustn't push a camera
      // the store hasn't caught up with yet. And the store echoing the engine
      // (syncCameraToStore) needs nothing here; setting the camera would also
      // reset an eased zoom's target mid-ease.
      const storeCamera = state.camera;
      if (
        storeCamera.x !== previousCamera.x ||
        storeCamera.y !== previousCamera.y ||
        storeCamera.zoom !== previousCamera.zoom
      ) {
        previousCamera = storeCamera;
        if (
          storeCamera.x !== this.camera.x ||
          storeCamera.y !== this.camera.y ||
          storeCamera.zoom !== this.camera.zoom
        ) {
          this.camera.setState({ x: storeCamera.x, y: storeCamera.y, zoom: storeCamera.zoom });
        }
      }

      // Update renderer with selection
      this.renderer.setSelection(state.selectedIds);

      // Update canvas cursor
      this.canvas.style.cursor = state.cursor;

      // Update tool overlay callback
      this.renderer.setToolOverlayCallback(
        this.toolManager.getToolOverlayCallback()
      );

      // Request render
      this.renderer.requestRender();
    });

    // Agent-change highlights (DSK-14): selecting a shape marks its agent
    // change seen, and a seen change isn't highlighted.
    this.unsubscribeAgentSeen = useAgentSeenStore.subscribe((state) => {
      this.renderer.setAgentSeen(state.seen);
      this.renderer.requestRender();
    });
    this.stopTrackingAgentSeen = trackAgentSeen();
  }

  /**
   * Sync renderer state from stores (initial sync).
   */
  private syncFromStores(): void {
    const documentState = useDocumentStore.getState();
    const sessionState = useSessionStore.getState();

    this.renderer.setShapes(documentState.shapes, documentState.shapeOrder);
    this.renderer.setSelection(sessionState.selectedIds);
    this.renderer.setAgentSeen(useAgentSeenStore.getState().seen);
    this.spatialIndex.rebuild(Object.values(documentState.shapes));
    this.renderer.setToolOverlayCallback(
      this.toolManager.getToolOverlayCallback()
    );

    // Update previous state tracking to match current state
    // This ensures incremental updates work correctly after async document loading
    this.previousShapes = documentState.shapes;
    this.previousShapeOrder = documentState.shapeOrder;
  }

  /**
   * Incrementally update the spatial index based on what changed.
   * Falls back to full rebuild for bulk changes (>50% shapes changed).
   */
  private updateSpatialIndexIncremental(
    prevShapes: Record<string, Shape>,
    prevOrder: string[],
    nextShapes: Record<string, Shape>,
    nextOrder: string[],
  ): void {
    // First sync or order length changed significantly → full rebuild
    if (prevOrder.length === 0 || Math.abs(nextOrder.length - prevOrder.length) > nextOrder.length * 0.5) {
      this.spatialIndex.rebuild(Object.values(nextShapes));
      return;
    }

    // Collect changes
    const added: Shape[] = [];
    const updated: Shape[] = [];
    const removedIds: string[] = [];

    // Find removed and updated shapes
    for (const id of prevOrder) {
      const nextShape = nextShapes[id];
      if (!nextShape) {
        removedIds.push(id);
      } else if (nextShape !== prevShapes[id]) {
        updated.push(nextShape);
      }
    }

    // Find added shapes
    for (const id of nextOrder) {
      if (!(id in prevShapes)) {
        const shape = nextShapes[id];
        if (shape) added.push(shape);
      }
    }

    const totalChanges = added.length + updated.length + removedIds.length;

    // If more than half the shapes changed, full rebuild is faster
    if (totalChanges > nextOrder.length * 0.5) {
      this.spatialIndex.rebuild(Object.values(nextShapes));
      return;
    }

    // Apply incremental changes
    if (removedIds.length > 0) this.spatialIndex.removeMany(removedIds);
    for (const shape of updated) this.spatialIndex.update(shape);
    for (const shape of added) this.spatialIndex.insert(shape);
  }

  /**
   * Update connector endpoints based on connected shapes.
   * Called when shapes change to keep connectors attached.
   * Also recalculates orthogonal routing waypoints.
   */
  private updateConnectors(shapes: Record<string, Shape>): void {
    const updates: Array<{ id: string; updates: Partial<ConnectorShape> }> = [];

    // Only reroute connectors actually affected by this change (bound to a
    // changed shape, or with an obstacle that moved into/out of their route),
    // instead of every orthogonal connector on every edit. For a bulk change
    // (initial load, page switch, import, select-all move) fall back to
    // considering all connectors — cheaper than per-connector corridor diffing.
    const changed = collectChangedShapes(this.previousShapes, shapes);
    const rerouteAll = changed.count > Object.keys(shapes).length * 0.5;

    for (const shape of Object.values(shapes)) {
      if (isConnector(shape)) {
        if (!rerouteAll && !isConnectorAffected(shape, changed)) continue;

        const connectorUpdates: Partial<ConnectorShape> = {};
        let hasChanges = false;

        // Check if this connector has any connected shapes
        if (shape.startShapeId || shape.endShapeId) {
          const endpointUpdates = updateConnectorEndpoints(shape, shapes);

          // Only include updates where positions actually changed
          const hasEndpointChanges =
            (endpointUpdates.x !== undefined && Math.abs(endpointUpdates.x - shape.x) > 0.001) ||
            (endpointUpdates.y !== undefined && Math.abs(endpointUpdates.y - shape.y) > 0.001) ||
            (endpointUpdates.x2 !== undefined && Math.abs(endpointUpdates.x2 - shape.x2) > 0.001) ||
            (endpointUpdates.y2 !== undefined && Math.abs(endpointUpdates.y2 - shape.y2) > 0.001);

          if (hasEndpointChanges) {
            Object.assign(connectorUpdates, endpointUpdates);
            hasChanges = true;
          }
        }

        // Recalculate orthogonal routing waypoints if in orthogonal mode
        if (shape.routingMode === 'orthogonal') {
          // Use updated positions if available, otherwise use current
          const currentConnector: ConnectorShape = {
            ...shape,
            x: connectorUpdates.x ?? shape.x,
            y: connectorUpdates.y ?? shape.y,
            x2: connectorUpdates.x2 ?? shape.x2,
            y2: connectorUpdates.y2 ?? shape.y2,
          };

          const newWaypoints = calculateConnectorWaypoints(currentConnector, shapes) ?? [];

          // Check if waypoints changed
          const waypointsChanged = !areWaypointsEqual(shape.waypoints, newWaypoints);

          if (waypointsChanged) {
            connectorUpdates.waypoints = newWaypoints;
            hasChanges = true;
          }
        }

        if (hasChanges) {
          updates.push({ id: shape.id, updates: connectorUpdates });
        }
      }
    }

    // Apply updates if any
    if (updates.length > 0) {
      const updateShape = useDocumentStore.getState().updateShape;
      for (const { id, updates: shapeUpdates } of updates) {
        updateShape(id, shapeUpdates);
      }
    }
  }

  // Event handlers

  private handlePointerEvent(event: NormalizedPointerEvent): void {
    // Update cursor world position for status bar display
    useSessionStore.getState().setCursorWorldPosition({
      x: event.worldPoint.x,
      y: event.worldPoint.y,
    });

    this.toolManager.handlePointerEvent(event);
  }

  /**
   * Handle keyboard events (both keydown and keyup).
   */
  private handleKeyEvent(event: KeyboardEvent): void {
    if (event.type === 'keydown') {
      this.handleKeyDown(event);
    } else if (event.type === 'keyup') {
      this.handleKeyUp(event);
    }
  }

  private handleKeyDown(event: KeyboardEvent): void {
    // Handle keyboard panning
    if (this.handleKeyboardPanDown(event)) {
      return;
    }

    // Let the active tool handle it first (tool shortcuts + tool keys).
    if (this.toolManager.handleKeyDown(event)) return;

    // Canvas-scope shortcuts via the central keyboard registry — including
    // copy/paste/group/ungroup (copy/paste bridge back to the engine clipboard
    // via docushark:copy-shapes / paste-shapes events).
    dispatchKey(event, 'canvas');
  }

  private handleKeyUp(event: KeyboardEvent): void {
    // Handle keyboard panning
    this.handleKeyboardPanUp(event);

    // Let tool manager handle
    this.toolManager.handleKeyUp(event);
  }

  /**
   * Handle keydown for keyboard navigation (pan, zoom, and shape nudging).
   * Returns true if the event was handled.
   */
  private handleKeyboardPanDown(event: KeyboardEvent): boolean {
    // Don't handle if modifiers are pressed (allow shortcuts)
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return false;
    }

    // Check key types
    const isPanKey = PAN_KEYS.has(event.key);
    const isArrowKey = ARROW_KEYS.has(event.key);
    const isZoomKey = ZOOM_KEYS.has(event.key);

    if (!isPanKey && !isArrowKey && !isZoomKey) {
      return false;
    }

    // Don't handle if we're editing text on canvas
    if (useSessionStore.getState().isEditingText()) {
      return false;
    }

    // Don't handle if focus is on an input/textarea/contenteditable element
    const activeEl = document.activeElement;
    if (activeEl) {
      const tagName = activeEl.tagName.toLowerCase();
      if (
        tagName === 'input' ||
        tagName === 'textarea' ||
        (activeEl as HTMLElement).isContentEditable
      ) {
        return false;
      }
    }

    // Prevent page scrolling
    event.preventDefault();

    // Arrow keys: nudge selected shapes if there's a selection, otherwise pan.
    // A read-only canvas can still have a selection (Select all), so there
    // they always pan.
    if (isArrowKey && !this.isReadOnly) {
      const selectedIds = useSessionStore.getState().getSelectedIds();
      if (selectedIds.length > 0) {
        this.nudgeSelectedShapes(event.key, event.shiftKey);
        return true;
      }
      // Fall through to pan if no selection
    }

    // Add key to active set for panning
    this.activePanKeys.add(event.key);

    // Start pan animation if not already running
    if (this.panAnimationId === null) {
      this.startPanAnimation();
    }

    return true;
  }

  /**
   * Nudge selected shapes in the direction of the arrow key.
   */
  private nudgeSelectedShapes(key: string, shiftHeld: boolean): void {
    const amount = shiftHeld ? NUDGE_AMOUNT * 10 : NUDGE_AMOUNT;
    let dx = 0;
    let dy = 0;

    switch (key) {
      case 'ArrowUp':
        dy = -amount;
        break;
      case 'ArrowDown':
        dy = amount;
        break;
      case 'ArrowLeft':
        dx = -amount;
        break;
      case 'ArrowRight':
        dx = amount;
        break;
    }

    if (dx === 0 && dy === 0) return;

    const selectedIds = useSessionStore.getState().getSelectedIds();
    const { shapes, shapeOrder } = useDocumentStore.getState();
    const updateShape = useDocumentStore.getState().updateShape;

    // What moves is what a drag moves: a selected frame brings what lies inside
    // it (DSK-238), and a group moves as its shapes (the group record itself has
    // no position of its own to move), each once.
    const moving: string[] = [];
    const seen = new Set<string>();
    const take = (id: string) => {
      const shape = shapes[id];
      if (!shape || seen.has(id)) return;
      seen.add(id);
      if (isGroup(shape)) shape.childIds.forEach(take);
      else moving.push(id);
    };
    withFrameContents(selectedIds, shapes, shapeOrder).forEach(take);

    // Push to history on first nudge
    pushHistory('Nudge shapes');

    for (const id of moving) {
      const shape = shapes[id];
      // Locked, or its position locked: it stays put, as it does in a drag.
      if (!shape || shape.locked || shape.lockedPosition) continue;

      // Update shape position based on shape type
      if ('x' in shape && 'y' in shape) {
        updateShape(id, {
          x: (shape as { x: number }).x + dx,
          y: (shape as { y: number }).y + dy,
        });
      }

      // Also update line/connector endpoints
      if ('x2' in shape && 'y2' in shape) {
        updateShape(id, {
          x2: (shape as { x2: number }).x2 + dx,
          y2: (shape as { y2: number }).y2 + dy,
        });
      }

      // Update spatial index
      const updatedShape = useDocumentStore.getState().shapes[id];
      if (updatedShape) {
        this.spatialIndex.update(updatedShape);
      }
    }

    this.renderer.requestRender();
  }

  /**
   * Handle keyup for keyboard panning.
   */
  private handleKeyboardPanUp(event: KeyboardEvent): void {
    // Remove key from active set
    this.activePanKeys.delete(event.key);

    // Stop animation if no keys are pressed — but keep it running while an
    // eased wheel zoom is still settling (it self-terminates when done).
    if (
      this.activePanKeys.size === 0 &&
      this.zoomFocalPoint === null &&
      this.panAnimationId !== null
    ) {
      cancelAnimationFrame(this.panAnimationId);
      this.panAnimationId = null;
    }
  }

  /**
   * Start the keyboard navigation animation loop.
   */
  private startPanAnimation(): void {
    // Idempotent: a single rAF loop drives both keyboard pan/zoom and the eased
    // wheel-zoom settling, so key-down and wheel-zoom can both call this freely
    // without spawning a second competing loop.
    if (this.panAnimationId !== null) return;

    const animate = () => {
      if (
        this.destroyed ||
        (this.activePanKeys.size === 0 &&
          this.zoomFocalPoint === null &&
          this.pendingPanX === 0 &&
          this.pendingPanY === 0)
      ) {
        this.panAnimationId = null;
        return;
      }

      // Calculate pan direction and zoom from active keys
      let dx = 0;
      let dy = 0;
      let zoomDir = 0;

      for (const key of this.activePanKeys) {
        switch (key) {
          // Pan keys - signs are flipped because camera.pan() subtracts the delta
          // W/Up = move view up = see content above = camera moves up (negative Y)
          case 'ArrowUp':
          case 'w':
          case 'W':
            dy += 1;
            break;
          case 'ArrowDown':
          case 's':
          case 'S':
            dy -= 1;
            break;
          case 'ArrowLeft':
          case 'a':
          case 'A':
            dx += 1;
            break;
          case 'ArrowRight':
          case 'd':
          case 'D':
            dx -= 1;
            break;
          // Zoom keys
          case 'q':
          case 'Q':
            zoomDir -= 1; // Zoom out
            break;
          case 'e':
          case 'E':
            zoomDir += 1; // Zoom in
            break;
        }
      }

      let needsRender = false;

      // Apply pan (adjust for zoom to maintain consistent screen speed)
      if (dx !== 0 || dy !== 0) {
        const panAmount = PAN_SPEED / this.camera.zoom;
        this.camera.pan(new Vec2(dx * panAmount, dy * panAmount));
        needsRender = true;
      }

      // Keyboard zoom (the preferred power-user path): direct per-frame zoom
      // centered on the viewport, with an acceleration ramp while the key is
      // held so a long press zooms progressively faster. Kept crisp/direct
      // rather than routed through the lerp-to-target path used by the wheel.
      if (zoomDir !== 0) {
        this.zoomHoldFrames += 1;
        // Acceleration ramp while Q/E is held — gentler than the wheel so it
        // isn't twitchy on a quick tap, but still ramps up on a long hold.
        const accel = Math.min(1 + this.zoomHoldFrames * 0.06, 4);
        const zoomFactor = 1 + zoomDir * ZOOM_SPEED * accel;
        const screenCenter = new Vec2(
          this.camera.screenWidth / 2,
          this.camera.screenHeight / 2
        );
        this.camera.zoomAt(screenCenter, zoomFactor);
        needsRender = true;
      } else {
        this.zoomHoldFrames = 0;
      }

      // Eased wheel pan: ease out the accumulated wheel/scroll delta so a chunky
      // mouse wheel pans smoothly instead of jumping per event (Slice 1 smoothing).
      if (this.pendingPanX !== 0 || this.pendingPanY !== 0) {
        const stepX = this.pendingPanX * WHEEL_PAN_SMOOTH;
        const stepY = this.pendingPanY * WHEEL_PAN_SMOOTH;
        // pan() moves the camera opposite a positive screen delta; negate so
        // content follows the scroll direction.
        this.camera.pan(new Vec2(-stepX, -stepY));
        this.pendingPanX -= stepX;
        this.pendingPanY -= stepY;
        // Snap sub-pixel remainders to zero so the ease terminates cleanly.
        if (Math.abs(this.pendingPanX) < 0.1) this.pendingPanX = 0;
        if (Math.abs(this.pendingPanY) < 0.1) this.pendingPanY = 0;
        needsRender = true;
      }

      // Eased wheel / Ctrl-scroll zoom: converge toward the camera's target
      // zoom around the focal point set in handleWheel (Slice 2).
      if (this.zoomFocalPoint) {
        const stillAnimating = this.camera.updateZoom(this.zoomFocalPoint, 0.2);
        needsRender = true;
        if (!stillAnimating) {
          this.zoomFocalPoint = null;
        }
      }

      if (needsRender) {
        this.renderer.requestRender();
      }

      // Continue animation
      this.panAnimationId = requestAnimationFrame(animate);
    };

    this.panAnimationId = requestAnimationFrame(animate);
  }

  /**
   * Copy the current selection to the engine clipboard. Invoked by the
   * `edit.copy` registry command via the `docushark:copy-shapes` event (it needs
   * the engine-held clipboard).
   */
  private copySelection(): void {
    const selectedIds = useSessionStore.getState().getSelectedIds();
    if (selectedIds.length === 0) return;
    const shapes = useDocumentStore.getState().shapes;
    // A group comes with everything in it (DSK-218): copied alone, its paste
    // pointed at the original children, which then drew twice.
    const ids: string[] = [];
    const take = (id: string) => {
      const shape = shapes[id];
      if (!shape || ids.includes(id)) return;
      ids.push(id);
      if (isGroup(shape)) shape.childIds.forEach(take);
    };
    selectedIds.forEach(take);
    clipboard = ids.map((id) => ({ ...shapes[id]! }));
  }

  /**
   * Paste the engine clipboard, select the new shapes, and feed the spatial
   * index. Invoked by the `edit.paste` registry command via the
   * `docushark:paste-shapes` event: a little offset from the copies, or centred
   * on the event's point (`requestPasteAt`, the canvas menu's "Paste here").
   * Lines and connectors move whole: their second endpoint and waypoints too.
   */
  private pasteClipboard(at?: { x: number; y: number }): void {
    // JP-370: nothing pastes onto a read-only canvas (the registry command is
    // also gated).
    if (this.isReadOnly) return;
    if (clipboard.length === 0) return;
    pushHistory('Paste shapes');

    const delta = at ? offsetToCentre(clipboard, at) : new Vec2(PASTE_OFFSET, PASTE_OFFSET);
    const newIds = new Map(clipboard.map((shape) => [shape.id, nanoid()]));
    const copies = clipboard.map((shape) => retargetCopy(translateShape(shape, delta), newIds));
    // Children of copied groups render through their group, as grouped shapes do.
    const nested = new Set(clipboard.flatMap((shape) => (isGroup(shape) ? shape.childIds : [])));
    const topLevel = clipboard.filter((shape) => !nested.has(shape.id)).map((shape) => newIds.get(shape.id)!);

    useDocumentStore.getState().addPastedShapes(copies, topLevel);
    for (const copy of copies) this.spatialIndex.insert(copy);

    useSessionStore.getState().select(topLevel);
    // The next paste lands a little offset from these.
    clipboard = clipboard.map((shape) => translateShape(shape, delta));
    this.renderer.requestRender();
  }

  /**
   * A finger or pen held still on the canvas (DSK-287): open the canvas's menu
   * there, as a right-click does. A touch screen never sends `contextmenu` for
   * a hold, so on an iPad the menu (Auto layout and the rest) was out of reach.
   * With the Select tool only: a drawing tool's press is the start of a shape.
   * The press's own gesture is abandoned first, so lifting the finger doesn't
   * click (which would change the selection the menu acts on) or drag.
   */
  private handleLongPress(clientX: number, clientY: number): boolean {
    if (this.toolManager.getActiveToolType() !== 'select') return false;
    this.toolManager.cancelGesture();
    this.canvas.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY, button: 2 }),
    );
    return true;
  }

  private handleWheel(event: WheelEvent, screenPoint: Vec2): void {
    // Let tool manager handle first
    const worldPoint = this.camera.screenToWorld(screenPoint);
    const handled = this.toolManager.handleWheel(event, worldPoint);

    if (handled) return;

    if (event.ctrlKey || event.metaKey) {
      // Zoom toward the cursor (Slice 2). Ctrl/⌘+scroll is the wheel zoom
      // gesture; on macOS/Windows a trackpad pinch also arrives here (the OS
      // sets ctrlKey). On Linux pinch emits nothing, so keyboard Q/E is the
      // guaranteed zoom — this path is the additive "classic" affordance.
      const baseZoomStep = 0.03; // ~3% per unit of delta
      const maxZoomStep = 0.25; // Cap maximum zoom change per event

      // Normalize deltaY (mouse wheel ~100, trackpad ~1-4) and accelerate
      // super-linearly in scroll velocity, capped per event. The 1.8x term
      // makes fast scrolls zoom harder. Tunable.
      const normalizedDelta = Math.abs(event.deltaY) / 100;
      const zoomStep = Math.min(
        baseZoomStep * normalizedDelta * (1 + 1.8 * normalizedDelta),
        maxZoomStep
      );
      const factor = event.deltaY > 0 ? 1 - zoomStep : 1 + zoomStep;

      // Accumulate onto the target zoom (so rapid ticks stack) and let the rAF
      // loop ease toward it. Do NOT call zoomAt directly — it overwrites the
      // target and would fight the ease.
      this.camera.setTargetZoom(screenPoint, this.camera.targetZoom * factor);
      this.zoomFocalPoint = screenPoint;
      this.startPanAnimation();
    } else {
      // Plain wheel / two-finger scroll -> pan both axes (Slice 1). The
      // previous behavior ignored deltaX, which is why trackpad horizontal
      // scroll was a no-op. A mouse wheel (deltaX === 0) with Shift held maps
      // its deltaY to horizontal pan (a wheel has no X axis).
      const horizontalFromShift = event.shiftKey && event.deltaX === 0;
      const panX = horizontalFromShift ? event.deltaY : event.deltaX;
      const panY = horizontalFromShift ? 0 : event.deltaY;
      if (panX === 0 && panY === 0) {
        // Zero-delta wheel: the two-finger touch gesture dispatches a synthetic
        // wheel purely to request a redraw after it has panned the camera
        // directly. Render immediately — routing a 0 delta through the smoothing
        // accumulator applies nothing and renders nothing, which froze touch
        // panning until release.
        this.renderer.requestRender();
      } else {
        // Accumulate the delta and let the rAF loop ease it out, so a chunky
        // mouse wheel pans smoothly instead of jumping per event. (A trackpad's
        // small continuous deltas are consumed within ~a frame, staying
        // responsive.)
        this.pendingPanX += panX;
        this.pendingPanY += panY;
        this.startPanAnimation();
      }
    }
  }
}

/**
 * Create and initialize an engine instance.
 * Convenience factory function.
 */
export function createEngine(
  canvas: HTMLCanvasElement,
  options?: EngineOptions
): Engine {
  return new Engine(canvas, options);
}
