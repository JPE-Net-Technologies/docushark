import { useCallback, useRef, useState, useEffect, useMemo, useLayoutEffect } from 'react';
import { commandShortcut } from '../engine/CommandRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { usePageStore } from '../store/pageStore';
import { useActiveDocReadOnly } from '../store/documentRegistry';
import { useHistoryStore } from '../store/historyStore';
import { useLayerViewStore, getMatchingShapeIds } from '../store/layerViewStore';
import { useSettingsStore } from '../store/settingsStore';
import { Shape, isGroup, GroupShape } from '../shapes/Shape';
import { nanoid } from 'nanoid';
import { LayerViewManager } from './LayerViewManager';
import { clampToViewport } from './contextMenuUtils';
import { ChevronDown, Eye, EyeOff, Crosshair, Lock, LockOpen, ArrowUp, ArrowDown, Group, Settings } from 'lucide-react';
import { Icon } from './icons';
import './LayerPanel.css';
import { RichSelect } from './components/RichSelect';
import { EdgeResizeHandle } from './layout/EdgeResizeHandle';
import { followPointerDrag } from './pointerDrag';
import { RowGrip, ROW_GRIP_HOST } from './components/RowGrip';
import { groupsHolding, groupsToJoin, layerListKey, planLayerDrop, shapesToMove } from './layerGroups';
import { findParentGroup } from '../shapes/GroupHierarchy';
import { PanelUnpinButton } from './layout/PanelUnpinButton';

/**
 * Drop zone type for layer reordering.
 */
interface DropZone {
  /** Above or below the row, as the list shows it (DSK-295), or into a group. */
  type: 'above' | 'below' | 'into-group';
  targetId: string;
  groupId: string | null; // null for top-level, groupId for within a group
}

/** Height constraints for resizable panel */
const MIN_HEIGHT = 100;
const MAX_HEIGHT = 500;
const DEFAULT_HEIGHT = 250;

/** Width constraints for horizontal resizing */
const MIN_WIDTH = 180;
const MAX_WIDTH = 600;
const DEFAULT_WIDTH = 340;
/** How close to the list's top or bottom edge a drag starts it scrolling (DSK-24). */
const AUTO_SCROLL_EDGE = 32;
/** The fastest auto-scroll, in pixels a frame. */
const AUTO_SCROLL_MAX = 12;
/** How far a finger moves on a grip before a tap becomes a drag, in px. */
const TOUCH_DRAG_SLOP = 4;

/**
 * Get a display name for a shape based on its type.
 */
function getShapeName(shape: Shape): string {
  switch (shape.type) {
    case 'rectangle':
      return 'Rectangle';
    case 'ellipse':
      return 'Ellipse';
    case 'line':
      return 'Line';
    case 'text':
      return 'Text';
    case 'connector':
      return 'Connector';
    case 'group':
      const group = shape as GroupShape;
      return group.name || `Group (${group.childIds.length})`;
    default:
      // Library shapes - capitalize the type
      return shape.type.charAt(0).toUpperCase() + shape.type.slice(1);
  }
}

/**
 * Get preview text for a shape (label, text content, etc.) for display in layer panel.
 * Returns null if the shape has no displayable text.
 */
function getShapePreviewText(shape: Shape): string | null {
  // Check for label property (Rectangle, Ellipse, Connector, LibraryShape)
  if ('label' in shape && typeof shape.label === 'string' && shape.label.trim()) {
    return shape.label.trim();
  }
  // Check for text property (TextShape)
  if ('text' in shape && typeof shape.text === 'string' && shape.text.trim()) {
    return shape.text.trim();
  }
  return null;
}

/**
 * Truncate text to a maximum length, adding ellipsis if needed.
 */
function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + '…';
}

/**
 * Preset colors for group color badges.
 */
const LAYER_COLOR_PRESETS = [
  '#ef4444', // red
  '#f97316', // orange
  '#eab308', // yellow
  '#22c55e', // green
  '#14b8a6', // teal
  '#3b82f6', // blue
  '#8b5cf6', // violet
  '#ec4899', // pink
];

/**
 * Find the parent group ID for a shape by searching through all groups.
 */
function findParentGroupId(shapeId: string, shapes: Record<string, Shape>): string | null {
  for (const shape of Object.values(shapes)) {
    if (isGroup(shape)) {
      const group = shape as GroupShape;
      if (group.childIds.includes(shapeId)) {
        return group.id;
      }
    }
  }
  return null;
}

/**
 * Get the effective layer color for a group, considering parent group inheritance.
 * Returns [color, isInherited] tuple.
 */
function getEffectiveGroupColor(
  shape: Shape,
  shapes: Record<string, Shape>,
  visited: Set<string> = new Set()
): [string | null, boolean] {
  if (!isGroup(shape)) return [null, false];

  const group = shape as GroupShape;
  if (group.layerColor) return [group.layerColor, false];

  // Check for parent group color (inheritance)
  if (visited.has(shape.id)) return [null, false]; // Prevent infinite loop
  visited.add(shape.id);

  const parentId = findParentGroupId(shape.id, shapes);
  if (parentId) {
    const parentShape = shapes[parentId];
    if (parentShape && isGroup(parentShape)) {
      const [parentColor] = getEffectiveGroupColor(parentShape, shapes, visited);
      if (parentColor) return [parentColor, true];
    }
  }

  return [null, false];
}

export interface LayerPanelProps {
  /**
   * Inside a side panel (DSK-26): a tab beside Properties, or a panel of its
   * own. No collapse header or resize handles; it fills its container, and the
   * list scrolls. Without it, the floating panel in the canvas.
   */
  embedded?: boolean;
  /**
   * Embedded with no tab or flyout header to name it (docked on its own): a
   * plain "Layers" heading with the count.
   */
  heading?: boolean;
  /**
   * Shows the Properties tab. Given when Layers is a tab beside Properties, it
   * adds "Show properties" to a row's menu.
   */
  onShowProperties?: (() => void) | undefined;
}

/**
 * Layer panel for viewing and managing shape z-order.
 * Displays all shapes with controls to:
 * - Reorder (drag to change z-order)
 * - Lock/unlock shapes
 * - Show/hide shapes
 * - Select shapes
 */
export function LayerPanel({ embedded = false, heading = false, onShowProperties }: LayerPanelProps = {}) {
  // The list re-renders when something it draws changes, not when a shape moves
  // (DSK-26): a drag changes geometry on every frame, and re-rendering a few
  // hundred rows each time made it stutter. `shapes` is the store's map as of
  // the last such change, current in everything the list reads.
  const listKey = useDocumentStore((state) => layerListKey(state.shapes, state.shapeOrder));
  const shapes = useMemo(() => useDocumentStore.getState().shapes, [listKey]);
  const shapeOrder = useDocumentStore((state) => state.shapeOrder);
  const reorderShapes = useDocumentStore((state) => state.reorderShapes);
  const updateShape = useDocumentStore((state) => state.updateShape);
  const groupShapes = useDocumentStore((state) => state.groupShapes);
  const ungroupShape = useDocumentStore((state) => state.ungroupShape);
  const deleteShapes = useDocumentStore((state) => state.deleteShapes);
  const moveShapeInHierarchy = useDocumentStore((state) => state.moveShapeInHierarchy);
  const reorderChildrenInGroup = useDocumentStore((state) => state.reorderChildrenInGroup);
  const selectedIds = useSessionStore((state) => state.selectedIds);
  const select = useSessionStore((state) => state.select);
  const addToSelection = useSessionStore((state) => state.addToSelection);
  const clearSelection = useSessionStore((state) => state.clearSelection);
  const focusOnShape = useSessionStore((state) => state.focusOnShape);
  // Open groups live in the session (DSK-26): a flyout unmounts its body on
  // every close, and a tab switch unmounts the list.
  const expandedGroups = useSessionStore((state) => state.expandedLayerGroups);
  const toggleLayerGroup = useSessionStore((state) => state.toggleLayerGroup);
  const setLayerGroupsExpanded = useSessionStore((state) => state.setLayerGroupsExpanded);
  const activePageId = usePageStore((state) => state.activePageId);
  // A view-only document: the list still selects and finds shapes, but changes
  // nothing, as the canvas doesn't.
  const readOnly = useActiveDocReadOnly();
  const push = useHistoryStore((state) => state.push);
  const layerClickFocusShape = useSettingsStore((state) => state.layerClickFocusShape);

  // Layer view store
  const views = useLayerViewStore((state) => state.views);
  const activeViewId = useLayerViewStore((state) => state.activeViewId);
  const setActiveView = useLayerViewStore((state) => state.setActiveView);
  const toggleShapeInView = useLayerViewStore((state) => state.toggleShapeInView);
  const isShapeInView = useLayerViewStore((state) => state.isShapeInView);

  // View manager modal state
  const [isViewManagerOpen, setIsViewManagerOpen] = useState(false);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; shapeId: string } | null>(null);
  const [adjustedContextMenuPos, setAdjustedContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  // Rename state
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);

  // Collapse state (collapsed by default)
  const [isCollapsed, setIsCollapsed] = useState(true);

  // The floating panel's size, from its two edge handles.
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [isResizing, setIsResizing] = useState(false);

  // Drag state for reordering
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  // The shapes a drag moves (DSK-24): the dragged row, or the selection it's in.
  const movingRef = useRef<string[]>([]);
  // Auto-scroll while dragging near the list's top or bottom edge (DSK-24):
  // pixels per frame, negative upward; a frame loop runs for the drag.
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollSpeed = useRef(0);

  // Where the list is scrolled to, kept as it scrolls: by the time an unmount's
  // cleanup runs, the list element is gone.
  const lastScrollRef = useRef(0);
  // The selection the list last revealed, and a reveal waiting for its rows:
  // the groups it opens render on the next commit.
  const revealedRef = useRef<Set<string>>(new Set());
  const pendingRevealRef = useRef<{ ids: Set<string>; tries: number } | null>(null);

  // Embedded, the list always shows: the side panel's tab or frame is its header.
  const collapsed = embedded ? false : isCollapsed;

  // "Show layers" opens the floating panel (DSK-26). A request from before this
  // mounted is old news.
  const sidePanelRequest = useSessionStore((state) => state.sidePanelRequest);
  const seenRequestRef = useRef(sidePanelRequest?.seq);
  useEffect(() => {
    if (!sidePanelRequest || sidePanelRequest.seq === seenRequestRef.current) return;
    seenRequestRef.current = sidePanelRequest.seq;
    if (!embedded && sidePanelRequest.tab === 'layers') setIsCollapsed(false);
  }, [sidePanelRequest, embedded]);

  // Toggle collapse
  const handleToggleCollapse = useCallback(() => {
    setIsCollapsed((prev) => {
      const newValue = !prev;
      // When collapsing, dispatch event to focus canvas
      if (newValue) {
        window.dispatchEvent(new CustomEvent('layer-panel-collapsed'));
      }
      return newValue;
    });
  }, []);

  // Display order is reversed (top of list = front = end of shapeOrder)
  const displayOrder = [...shapeOrder].reverse();

  // Filter displayOrder based on active view
  const filteredDisplayOrder = useMemo(() => {
    if (!activeViewId) return displayOrder;

    const activeView = views.find((v) => v.id === activeViewId);
    if (!activeView) return displayOrder;

    const matchingIds = new Set(getMatchingShapeIds(activeView, shapes, shapeOrder));
    return displayOrder.filter((id) => matchingIds.has(id));
  }, [displayOrder, activeViewId, views, shapes, shapeOrder]);

  const showList = !collapsed && displayOrder.length > 0;

  // The list comes back where it was on this page (DSK-26): a flyout closing, a
  // tab switch or a page switch unmounts it or swaps its rows.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!showList || !list || !activePageId) return;
    const saved = useSessionStore.getState().layerListScroll[activePageId] ?? 0;
    list.scrollTop = saved;
    lastScrollRef.current = saved;
    return () => {
      useSessionStore.getState().saveLayerListScroll(activePageId, lastScrollRef.current);
    };
  }, [showList, activePageId]);

  // Mounting reveals the selection afresh. StrictMode's rehearsal unmounts and
  // remounts with the refs kept, so this can't rely on a fresh ref.
  useLayoutEffect(() => () => {
    revealedRef.current = new Set();
  }, []);

  // Reveal the selection (DSK-26): what's newly selected, on the canvas or here,
  // or all of it when the list opens. The groups holding it open, and if none
  // of it is in view, the first of it scrolls into view.
  useLayoutEffect(() => {
    if (!showList) {
      // Hidden: the next showing reveals the whole selection.
      revealedRef.current = new Set();
      return;
    }
    const before = revealedRef.current;
    revealedRef.current = selectedIds;
    const added = [...selectedIds].filter((id) => !before.has(id));
    if (added.length === 0) return;
    setLayerGroupsExpanded(groupsHolding(useDocumentStore.getState().shapes, added), true);
    pendingRevealRef.current = { ids: new Set(added), tries: 0 };
  }, [selectedIds, showList, setLayerGroupsExpanded]);

  // Runs after every commit: rows in groups opened above appear one commit later.
  useLayoutEffect(() => {
    const pending = pendingRevealRef.current;
    const list = listRef.current;
    if (!pending || !list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-layer-id]')).filter((row) =>
      pending.ids.has(row.dataset['layerId'] ?? ''),
    );
    if (rows.length === 0) {
      // Not drawn yet (a group still opening), or hidden by the active view.
      pending.tries += 1;
      if (pending.tries > 2) pendingRevealRef.current = null;
      return;
    }
    pendingRevealRef.current = null;
    const view = list.getBoundingClientRect();
    const inView = rows.some((row) => {
      const box = row.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    });
    // jsdom has no scrollIntoView.
    if (!inView) rows[0]!.scrollIntoView?.({ block: 'nearest' });
  });

  // A finger or a pen on a grip (DSK-294): the browser's own drag, which a long
  // press can start on the row, must not run beside it.
  const pointerDragRef = useRef(false);

  // Handle drag start for any layer item
  const handleDragStart = useCallback((e: React.DragEvent, id: string) => {
    if (pointerDragRef.current) {
      e.preventDefault();
      return;
    }
    movingRef.current = shapesToMove(shapes, shapeOrder, id, selectedIds);
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
    // Add a small delay for visual feedback
    const target = e.currentTarget as HTMLElement;
    target.style.opacity = '0.5';
  }, [shapes, shapeOrder, selectedIds]);

  // Where a drop over `row` at `clientY` would land: the middle third of a
  // group goes into it, otherwise above or below by the row's halves. Only a
  // drop the panel would carry out counts (DSK-24): not onto a moving shape,
  // nor a group into itself or a group inside it. Mouse and finger alike.
  const dropZoneAt = useCallback(
    (row: Element, clientY: number, targetId: string, targetGroupId: string | null, isGroupItem: boolean): DropZone | null => {
      const rect = row.getBoundingClientRect();
      const y = clientY - rect.top;
      const third = rect.height / 3;
      let type: DropZone['type'];
      if (isGroupItem && y > third && y < rect.height - third) type = 'into-group';
      else if (y < rect.height / 2) type = 'above';
      else type = 'below';
      const zone = { type, targetId, groupId: targetGroupId };
      return planLayerDrop(shapes, shapeOrder, movingRef.current, zone) ? zone : null;
    },
    [shapes, shapeOrder],
  );

  // Carry out a drop: every moving shape lands together (DSK-24), moved into
  // the target's container, then the container takes the planned order, in
  // one undo step.
  const commitDrop = useCallback((moving: string[], zone: DropZone) => {
    const plan = planLayerDrop(shapes, shapeOrder, moving, zone);
    if (!plan) return;
    push(moving.length > 1 ? 'Move layers' : 'Move layer');
    for (const id of moving) {
      const parent = findParentGroup(id, useDocumentStore.getState().shapes)?.id ?? null;
      if (parent !== plan.containerId) moveShapeInHierarchy(id, plan.containerId);
    }
    if (plan.containerId) reorderChildrenInGroup(plan.containerId, plan.order);
    else reorderShapes(plan.order);
    if (zone.type === 'into-group') setLayerGroupsExpanded([zone.targetId], true);
  }, [shapes, shapeOrder, push, moveShapeInHierarchy, reorderChildrenInGroup, reorderShapes, setLayerGroupsExpanded]);

  // Handle drag over - determine drop zone based on position
  const handleDragOver = useCallback((e: React.DragEvent, targetId: string, targetGroupId: string | null, isGroupItem: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';

    if (!draggedId) return;
    if (draggedId === targetId) {
      // Back over the dragged row: the place shown over another row no longer applies.
      setDropZone(null);
      return;
    }

    setDropZone(dropZoneAt(e.currentTarget, e.clientY, targetId, targetGroupId, isGroupItem));
  }, [draggedId, dropZoneAt]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    // Only clear if leaving the layer panel entirely
    const relatedTarget = e.relatedTarget as HTMLElement;
    if (!relatedTarget || !e.currentTarget.contains(relatedTarget)) {
      setDropZone(null);
    }
  }, []);

  // Handle drop - move shape to new location
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    if (!draggedId || !dropZone) {
      setDraggedId(null);
      setDropZone(null);
      return;
    }

    commitDrop(movingRef.current.length > 0 ? movingRef.current : [draggedId], dropZone);

    setDraggedId(null);
    setDropZone(null);
  }, [draggedId, dropZone, commitDrop]);

  const handleDragEnd = useCallback((e: React.DragEvent) => {
    // Reset opacity
    const target = e.currentTarget as HTMLElement;
    target.style.opacity = '1';

    setDraggedId(null);
    setDropZone(null);
  }, []);

  // Auto-scroll (DSK-24). Capture phase: the rows stop their own dragover
  // from bubbling. The nearer the edge, the faster, up to 12px a frame.
  const handleListDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!draggedId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const edge = Math.min(AUTO_SCROLL_EDGE, rect.height / 4);
    const fromTop = e.clientY - rect.top;
    const fromBottom = rect.bottom - e.clientY;
    if (fromTop < edge) autoScrollSpeed.current = -Math.ceil(AUTO_SCROLL_MAX * (1 - fromTop / edge));
    else if (fromBottom < edge) autoScrollSpeed.current = Math.ceil(AUTO_SCROLL_MAX * (1 - fromBottom / edge));
    else autoScrollSpeed.current = 0;
  }, [draggedId]);

  const handleListDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const related = e.relatedTarget as Node | null;
    if (!related || !e.currentTarget.contains(related)) autoScrollSpeed.current = 0;
  }, []);

  // A finger or a pen reorders by the grip (DSK-294): the browser's own drag
  // and drop, which the mouse uses, isn't a dependable touch path. The drag
  // starts once the finger has moved a few pixels, so a tap still selects the
  // row; the drop follows the same rules as the mouse's.
  const handleGripPointerDown = useCallback((e: React.PointerEvent, id: string) => {
    if (e.pointerType === 'mouse' || !e.isPrimary || readOnly) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The document still hears the pointer.
    }
    const start = { x: e.clientX, y: e.clientY };
    pointerDragRef.current = true;
    let started = false;
    let zone: DropZone | null = null;
    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < TOUCH_DRAG_SLOP) return;
        started = true;
        movingRef.current = shapesToMove(shapes, shapeOrder, id, selectedIds);
        setDraggedId(id);
      }
      ev.preventDefault();
      const list = listRef.current;
      if (list) {
        const rect = list.getBoundingClientRect();
        const edge = Math.min(AUTO_SCROLL_EDGE, rect.height / 4);
        const fromTop = ev.clientY - rect.top;
        const fromBottom = rect.bottom - ev.clientY;
        if (fromTop < edge) autoScrollSpeed.current = -Math.ceil(AUTO_SCROLL_MAX * (1 - Math.max(0, fromTop) / edge));
        else if (fromBottom < edge) autoScrollSpeed.current = Math.ceil(AUTO_SCROLL_MAX * (1 - Math.max(0, fromBottom) / edge));
        else autoScrollSpeed.current = 0;
      }
      const row = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-layer-id]');
      const targetId = row?.dataset['layerId'];
      zone =
        row && targetId && targetId !== id
          ? dropZoneAt(row, ev.clientY, targetId, row.dataset['layerParent'] || null, row.dataset['layerGroup'] === 'true')
          : null;
      setDropZone(zone);
    };
    const onEnd = (ev: PointerEvent) => {
      stop();
      pointerDragRef.current = false;
      if (!started) return;
      // A pen's release clicks the grip, like a mouse's; the row would take
      // that click as a selection and drop the rest of the dragged selection.
      const swallow = (click: MouseEvent) => {
        click.stopPropagation();
        click.preventDefault();
      };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 0);
      if (ev.type === 'pointerup' && zone) commitDrop(movingRef.current.length > 0 ? movingRef.current : [id], zone);
      setDraggedId(null);
      setDropZone(null);
    };
    const stop = followPointerDrag(onMove, onEnd);
  }, [readOnly, shapes, shapeOrder, selectedIds, dropZoneAt, commitDrop]);

  useEffect(() => {
    if (!draggedId) return;
    let frame = 0;
    const tick = () => {
      const list = listRef.current;
      if (list && autoScrollSpeed.current !== 0) list.scrollTop += autoScrollSpeed.current;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      autoScrollSpeed.current = 0;
    };
  }, [draggedId]);

  const handleToggleLock = useCallback((id: string, currentLocked: boolean) => {
    push(currentLocked ? 'Unlock shape' : 'Lock shape');
    updateShape(id, { locked: !currentLocked });
  }, [push, updateShape]);

  const handleToggleVisibility = useCallback((id: string, currentVisible: boolean) => {
    push(currentVisible ? 'Hide shape' : 'Show shape');
    updateShape(id, { visible: !currentVisible });
  }, [push, updateShape]);

  const handleSelectShape = useCallback((e: React.MouseEvent, id: string) => {
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      addToSelection([id]);
    } else {
      select([id]);
    }
    // Focus camera on the shape and trigger emphasis animation (if enabled)
    if (layerClickFocusShape) {
      focusOnShape(id);
    }
  }, [addToSelection, select, focusOnShape, layerClickFocusShape]);

  // Manually focus on a shape (used by focus button)
  const handleFocusShape = useCallback((e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    focusOnShape(id);
  }, [focusOnShape]);

  // Bring to front or send to back within the shape's own container: the
  // page's top level, or its group, which only the top level used to be
  // (DSK-295). One undo step, and none when it's already there.
  const moveToEnd = useCallback((id: string, end: 'front' | 'back', label: string) => {
    const current = useDocumentStore.getState();
    const parent = findParentGroup(id, current.shapes);
    const order = parent ? parent.childIds : current.shapeOrder;
    const index = order.indexOf(id);
    if (index === -1 || index === (end === 'front' ? order.length - 1 : 0)) return;
    const next = order.filter((other) => other !== id);
    if (end === 'front') next.push(id);
    else next.unshift(id);
    push(label);
    if (parent) reorderChildrenInGroup(parent.id, next);
    else reorderShapes(next);
  }, [push, reorderChildrenInGroup, reorderShapes]);

  const handleMoveToFront = useCallback((id: string) => moveToEnd(id, 'front', 'Bring to front'), [moveToEnd]);

  const handleMoveToBack = useCallback((id: string) => moveToEnd(id, 'back', 'Send to back'), [moveToEnd]);

  const handleToggleExpand = useCallback((id: string) => {
    toggleLayerGroup(id);
  }, [toggleLayerGroup]);

  // Group selected shapes
  const handleGroupSelected = useCallback(() => {
    const selectedArray = Array.from(selectedIds);
    if (selectedArray.length >= 2) {
      push('Group shapes');
      const groupId = nanoid();
      groupShapes(selectedArray, groupId);
      select([groupId]);
    }
    setContextMenu(null);
  }, [selectedIds, push, groupShapes, select]);

  // Add the shapes to a group (DSK-25), in one undo step. Appended in their
  // stacking order, so they keep it inside the group.
  const handleAddToGroup = useCallback((groupId: string, ids: readonly string[]) => {
    push('Add to group');
    for (const id of ids) moveShapeInHierarchy(id, groupId);
    setLayerGroupsExpanded([groupId], true);
    setContextMenu(null);
  }, [push, moveShapeInHierarchy, setLayerGroupsExpanded]);

  // Ungroup a specific group
  const handleUngroup = useCallback((groupId: string) => {
    const shape = shapes[groupId];
    if (shape && isGroup(shape)) {
      push('Ungroup shapes');
      const childIds = [...shape.childIds];
      ungroupShape(groupId);
      select(childIds);
    }
    setContextMenu(null);
  }, [shapes, push, ungroupShape, select]);

  // Delete a shape
  const handleDelete = useCallback((id: string) => {
    push('Delete shape');
    deleteShapes([id]);
    clearSelection();
    setContextMenu(null);
  }, [push, deleteShapes, clearSelection]);

  // Start renaming a group
  const handleStartRename = useCallback((groupId: string) => {
    const shape = shapes[groupId];
    if (shape && isGroup(shape)) {
      const currentName = shape.name || '';
      setRenamingGroupId(groupId);
      setRenameValue(currentName);
      setContextMenu(null);
    }
  }, [shapes]);

  // Set group layer color
  const handleSetGroupColor = useCallback((groupId: string, color: string | null) => {
    push(color ? 'Set group color' : 'Clear group color');
    updateShape(groupId, { layerColor: color || undefined } as Partial<Shape>);
    setContextMenu(null);
  }, [push, updateShape]);

  // Finish renaming a group
  const handleFinishRename = useCallback(() => {
    if (renamingGroupId) {
      push('Rename group');
      updateShape(renamingGroupId, { name: renameValue.trim() || undefined } as Partial<Shape>);
      setRenamingGroupId(null);
      setRenameValue('');
    }
  }, [renamingGroupId, renameValue, push, updateShape]);

  // Cancel renaming
  const handleCancelRename = useCallback(() => {
    setRenamingGroupId(null);
    setRenameValue('');
  }, []);

  // Auto-select text when entering rename mode
  useEffect(() => {
    if (renamingGroupId && renameInputRef.current) {
      // Use requestAnimationFrame to ensure the input is mounted and focused
      requestAnimationFrame(() => {
        renameInputRef.current?.select();
      });
    }
  }, [renamingGroupId]);

  // Context menu handlers
  const handleContextMenu = useCallback((e: React.MouseEvent, shapeId: string) => {
    e.preventDefault();
    e.stopPropagation();
    // A view-only document offers only Show properties and Add to View.
    if (readOnly && !onShowProperties && views.length === 0) return;
    setContextMenu({ x: e.clientX, y: e.clientY, shapeId });
  }, [readOnly, onShowProperties, views.length]);

  // The row's shape in Properties (DSK-26): selected, unless it's already part
  // of the selection, which then stays whole.
  const handleShowProperties = useCallback((id: string) => {
    if (!useSessionStore.getState().selectedIds.has(id)) select([id]);
    onShowProperties?.();
    setContextMenu(null);
  }, [select, onShowProperties]);

  // Close context menu on click outside
  useEffect(() => {
    if (!contextMenu) {
      setAdjustedContextMenuPos(null);
      return;
    }

    const handleClick = () => setContextMenu(null);
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // The menu's Escape: a flyout holding the list (DSK-26) listens on the
      // window, after the document, and would close too.
      e.stopPropagation();
      setContextMenu(null);
    };

    const timeoutId = setTimeout(() => {
      document.addEventListener('click', handleClick);
      document.addEventListener('keydown', handleEscape);
    }, 0);

    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener('click', handleClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [contextMenu]);

  // Adjust context menu position to stay within viewport
  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;

    const menu = contextMenuRef.current;
    const rect = menu.getBoundingClientRect();
    const adjusted = clampToViewport(contextMenu.x, contextMenu.y, rect.width, rect.height);
    setAdjustedContextMenuPos(adjusted);
  }, [contextMenu]);

  /**
   * Render a layer item (shape or group child).
   * @param shape - The shape to render
   * @param parentGroupId - ID of the parent group (null for top-level)
   */
  const renderLayerItem = useCallback((
    shape: Shape,
    parentGroupId: string | null
  ) => {
    const id = shape.id;
    const isSelected = selectedIds.has(id);
    const isDragging = draggedId === id;
    const isGroupShape = isGroup(shape);
    const isExpanded = expandedGroups.has(id);
    const isChild = parentGroupId !== null;

    // Calculate drop indicator styles
    const isDropAbove = dropZone?.targetId === id && dropZone?.type === 'above';
    const isDropBelow = dropZone?.targetId === id && dropZone?.type === 'below';
    const isDropInto = dropZone?.targetId === id && dropZone?.type === 'into-group';

    const classNames = [
      'layer-item',
      ROW_GRIP_HOST,
      isSelected && 'selected',
      isDragging && 'dragging',
      isChild && 'child',
      isDropAbove && 'drop-above',
      isDropBelow && 'drop-below',
      isDropInto && 'drop-into',
    ].filter(Boolean).join(' ');

    return (
      <div key={id}>
        <div
          className={classNames}
          data-layer-id={id}
          data-layer-parent={parentGroupId ?? ''}
          data-layer-group={isGroupShape ? 'true' : 'false'}
          draggable={!readOnly}
          onDragStart={(e) => handleDragStart(e, id)}
          onDragOver={(e) => handleDragOver(e, id, parentGroupId, isGroupShape)}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onDragEnd={handleDragEnd}
          onClick={(e) => handleSelectShape(e, id)}
          onContextMenu={(e) => handleContextMenu(e, id)}
        >
          {/* A group's grip shows under a finger only: a mouse drags the whole row. */}
          {isGroupShape && !readOnly && (
            <RowGrip
              className="layer-item-drag-handle layer-item-drag-handle--group"
              aria-hidden="true"
              onPointerDown={(e) => handleGripPointerDown(e, id)}
            />
          )}
          {/* Expand/collapse toggle for groups */}
          {isGroupShape ? (
            <button
              className="layer-item-expand-btn"
              onClick={(e) => {
                e.stopPropagation();
                handleToggleExpand(id);
              }}
              title={isExpanded ? 'Collapse' : 'Expand'}
            >
              <ChevronIcon collapsed={!isExpanded} />
            </button>
          ) : (
            <RowGrip
              className="layer-item-drag-handle"
              size={12}
              aria-hidden="true"
              onPointerDown={(e) => handleGripPointerDown(e, id)}
            />
          )}

          {/* Color badge for groups */}
          {isGroupShape && (() => {
            const [effectiveColor, isInherited] = getEffectiveGroupColor(shape, shapes);
            return effectiveColor ? (
              <span
                className={`layer-item-color-badge ${isInherited ? 'inherited' : ''}`}
                style={{ backgroundColor: effectiveColor }}
                title={isInherited ? 'Inherited from parent group' : 'Group color'}
              />
            ) : null;
          })()}

          <div className="layer-item-info">
            {renamingGroupId === id ? (
              <input
                ref={renameInputRef}
                type="text"
                className="layer-item-rename-input"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={handleFinishRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleFinishRename();
                  if (e.key === 'Escape') handleCancelRename();
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
                autoFocus
              />
            ) : (
              <span className="layer-item-type">{getShapeName(shape)}</span>
            )}
            <span className="layer-item-id">{id.slice(0, 6)}</span>
            {/* Preview text for shapes with labels/text */}
            {(() => {
              const previewText = getShapePreviewText(shape);
              return previewText ? (
                <span className="layer-item-preview" title={previewText}>
                  {truncateText(previewText, 24)}
                </span>
              ) : null;
            })()}
          </div>

          <div className="layer-item-actions">
            <button
              className="layer-action-btn"
              onClick={(e) => handleFocusShape(e, id)}
              title="Focus on shape"
            >
              <Icon icon={Crosshair} size={14} />
            </button>
            <button
              className={`layer-action-btn ${shape.visible ? '' : 'inactive'}`}
              onClick={(e) => {
                e.stopPropagation();
                handleToggleVisibility(id, shape.visible);
              }}
              disabled={readOnly}
              title={shape.visible ? 'Hide' : 'Show'}
            >
              {shape.visible ? <Icon icon={Eye} size={14} /> : <Icon icon={EyeOff} size={14} />}
            </button>
            <button
              className={`layer-action-btn ${shape.locked ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                handleToggleLock(id, shape.locked);
              }}
              disabled={readOnly}
              title={shape.locked ? 'Unlock' : 'Lock'}
            >
              {shape.locked ? <Icon icon={Lock} size={14} /> : <Icon icon={LockOpen} size={14} />}
            </button>
            {/* Embedded, the side panel is narrower: these two stay in the
                row's menu, and dragging, so the name keeps its room. */}
            {!readOnly && !embedded && (
              <>
                <button
                  className="layer-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleMoveToFront(id);
                  }}
                  title="Bring to front"
                >
                  <Icon icon={ArrowUp} size={14} />
                </button>
                <button
                  className="layer-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleMoveToBack(id);
                  }}
                  title="Send to back"
                >
                  <Icon icon={ArrowDown} size={14} />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Render children if this is an expanded group: front first, as the
            top level is (DSK-295); childIds are bottom first. */}
        {isGroupShape && isExpanded && (
          <div className="layer-group-children">
            {[...(shape as GroupShape).childIds].reverse().map((childId) => {
              const childShape = shapes[childId];
              if (!childShape) return null;
              return renderLayerItem(childShape, id);
            })}
          </div>
        )}
      </div>
    );
  }, [
    selectedIds, draggedId, dropZone, expandedGroups, shapes,
    handleDragStart, handleDragOver, handleDragLeave, handleDrop, handleDragEnd,
    handleSelectShape, handleFocusShape, handleToggleExpand, handleToggleVisibility, handleToggleLock,
    handleMoveToFront, handleMoveToBack, handleContextMenu, renamingGroupId, renameValue,
    handleFinishRename, handleCancelRename, readOnly, embedded
  ]);

  if (displayOrder.length === 0) {
    if (embedded) {
      return (
        <div className="layer-panel layer-panel--embedded">
          {heading && (
            <div className="layer-panel-header layer-panel-header--static">
              <span>Layers</span>
              <PanelUnpinButton panelId="layers" label="Layers" />
            </div>
          )}
          <div className="layer-panel-empty">No shapes on this page</div>
        </div>
      );
    }
    return (
      <div className={`layer-panel ${isCollapsed ? 'collapsed' : ''}`}>
        <div
          className="layer-panel-header"
          onClick={handleToggleCollapse}
          title={isCollapsed ? 'Expand' : 'Collapse'}
        >
          <ChevronIcon collapsed={isCollapsed} />
          <span>Layers</span>
        </div>
        {!isCollapsed && (
          <div className="layer-panel-empty">No shapes</div>
        )}
      </div>
    );
  }

  return (
    <div
      className={
        embedded
          ? 'layer-panel layer-panel--embedded'
          : `layer-panel ${isCollapsed ? 'collapsed' : ''} ${isResizing ? 'resizing' : ''}`
      }
      style={collapsed || embedded ? undefined : { height, width }}
    >
      {/* Floating only: the side panel's frame sizes an embedded list. */}
      {!embedded && !collapsed && (
        <EdgeResizeHandle
          className="layer-panel-resize-handle-vertical"
          edge="top"
          size={height}
          min={MIN_HEIGHT}
          max={MAX_HEIGHT}
          onResize={setHeight}
          onResizeStart={() => setIsResizing(true)}
          onResizeEnd={() => setIsResizing(false)}
          label="Resize the Layers panel's height"
        />
      )}
      {!embedded && !collapsed && (
        <EdgeResizeHandle
          className="layer-panel-resize-handle-horizontal"
          edge="right"
          size={width}
          min={MIN_WIDTH}
          max={MAX_WIDTH}
          onResize={setWidth}
          onResizeStart={() => setIsResizing(true)}
          onResizeEnd={() => setIsResizing(false)}
          label="Resize the Layers panel's width"
        />
      )}
      {/* Embedded, the tab ("Layers 24") or the flyout's title names the list;
          docked on its own, a plain heading does. */}
      {embedded && heading && (
        <div className="layer-panel-header layer-panel-header--static">
          <span>Layers ({displayOrder.length})</span>
          <PanelUnpinButton panelId="layers" label="Layers" />
        </div>
      )}
      {!embedded && (
        <div
          className="layer-panel-header"
          onClick={handleToggleCollapse}
          title={isCollapsed ? 'Expand' : 'Collapse'}
        >
          <ChevronIcon collapsed={isCollapsed} />
          <span>Layers ({displayOrder.length})</span>
        </div>
      )}
      {!collapsed && (
        <>
          {/* View selector */}
          {views.length > 0 && (
            <div className="layer-view-selector" onClick={(e) => e.stopPropagation()}>
              {/* Clicks here, and in the select's menu (a portal, but a React
                  child), mustn't reach the panel's own click handling. */}
              <RichSelect
                size="compact"
                label="Layer view"
                value={activeViewId || ''}
                items={[
                  { value: '', label: 'All Layers' },
                  ...views.map((view) => ({ value: view.id, label: view.name })),
                ]}
                onChange={(next) => setActiveView(next || null)}
              />
              <button
                className="layer-view-manage-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsViewManagerOpen(true);
                }}
                title="Manage views"
              >
                <Icon icon={Settings} size={14} />
              </button>
            </div>
          )}
          {views.length === 0 && (
            <div className="layer-view-selector layer-view-selector-empty">
              <button
                className="layer-view-create-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsViewManagerOpen(true);
                }}
              >
                + Create View
              </button>
            </div>
          )}
          {/* Group button when 2+ shapes selected */}
          {!readOnly && selectedIds.size >= 2 && (
            <div className="layer-panel-actions">
              <button
                className="layer-panel-action-btn"
                onClick={handleGroupSelected}
                title={`Group selected shapes (${commandShortcut('edit.group') ?? ''})`}
              >
                <Icon icon={Group} size={14} /> Group Selected
              </button>
            </div>
          )}
          <div
            className="layer-panel-list"
            ref={listRef}
            onScroll={(e) => {
              lastScrollRef.current = e.currentTarget.scrollTop;
            }}
            onDragOverCapture={handleListDragOver}
            onDragLeave={handleListDragLeave}
          >
            {filteredDisplayOrder.map((id) => {
              const shape = shapes[id];
              if (!shape) return null;
              return renderLayerItem(shape, null);
            })}
          </div>
        </>
      )}

      {/* Context menu */}
      {contextMenu && (() => {
        const menuPos = adjustedContextMenuPos ?? { x: contextMenu.x, y: contextMenu.y };
        return (
        <div
          ref={contextMenuRef}
          className="layer-context-menu"
          style={{ left: menuPos.x, top: menuPos.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Beside Properties (DSK-26): this shape's properties, one click away. */}
          {onShowProperties && (
            <>
              <button
                className="layer-context-menu-item"
                onClick={() => handleShowProperties(contextMenu.shapeId)}
              >
                Show properties
              </button>
              {!readOnly && <div className="layer-context-menu-separator" />}
            </>
          )}
          {/* A view-only document changes nothing from here. */}
          {!readOnly && (
          <>
          {shapes[contextMenu.shapeId] && isGroup(shapes[contextMenu.shapeId]!) && (
            <>
              <button
                className="layer-context-menu-item"
                onClick={() => handleStartRename(contextMenu.shapeId)}
              >
                Rename
              </button>
              {/* Set Color submenu */}
              <div className="layer-context-menu-submenu">
                <button className="layer-context-menu-item layer-context-menu-submenu-trigger">
                  Set Color
                  <span className="layer-context-menu-arrow">▶</span>
                </button>
                <div className="layer-context-menu-submenu-content">
                  <div className="layer-color-picker-grid">
                    {LAYER_COLOR_PRESETS.map((color) => (
                      <button
                        key={color}
                        className="layer-color-swatch"
                        style={{ backgroundColor: color }}
                        onClick={() => handleSetGroupColor(contextMenu.shapeId, color)}
                        title={color}
                      />
                    ))}
                  </div>
                  <button
                    className="layer-context-menu-item"
                    onClick={() => handleSetGroupColor(contextMenu.shapeId, null)}
                  >
                    Clear Color
                  </button>
                </div>
              </div>
              <button
                className="layer-context-menu-item"
                onClick={() => handleUngroup(contextMenu.shapeId)}
              >
                Ungroup
              </button>
            </>
          )}
          {selectedIds.size >= 2 && (
            <button
              className="layer-context-menu-item"
              onClick={handleGroupSelected}
            >
              Group Selected
            </button>
          )}
          {/* Add to Group (DSK-25): the clicked shape, or the selection it's in. */}
          {(() => {
            const moving = shapesToMove(shapes, shapeOrder, contextMenu.shapeId, selectedIds);
            const targets = groupsToJoin(shapes, shapeOrder, moving);
            if (targets.length === 0) return null;
            return (
              <div className="layer-context-menu-submenu">
                <button className="layer-context-menu-item layer-context-menu-submenu-trigger">
                  Add to Group
                  <span className="layer-context-menu-arrow">▶</span>
                </button>
                <div className="layer-context-menu-submenu-content">
                  {targets.map(({ id, depth }) => (
                    <button
                      key={id}
                      className="layer-context-menu-item layer-context-menu-item--nested"
                      style={{ '--layer-depth': depth } as React.CSSProperties}
                      onClick={() => handleAddToGroup(id, moving)}
                    >
                      {getShapeName(shapes[id]!)}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
          <button
            className="layer-context-menu-item"
            onClick={() => handleMoveToFront(contextMenu.shapeId)}
          >
            Bring to Front
          </button>
          <button
            className="layer-context-menu-item"
            onClick={() => handleMoveToBack(contextMenu.shapeId)}
          >
            Send to Back
          </button>
          </>
          )}
          {/* Add to View submenu */}
          {views.length > 0 && (
            <>
              {(!readOnly || onShowProperties) && <div className="layer-context-menu-separator" />}
              <div className="layer-context-menu-submenu">
                <button className="layer-context-menu-item layer-context-menu-submenu-trigger">
                  Add to View
                  <span className="layer-context-menu-arrow">▶</span>
                </button>
                <div className="layer-context-menu-submenu-content">
                  {views.map((view) => (
                    <button
                      key={view.id}
                      className="layer-context-menu-item"
                      onClick={() => {
                        toggleShapeInView(view.id, contextMenu.shapeId);
                        setContextMenu(null);
                      }}
                    >
                      {isShapeInView(view.id, contextMenu.shapeId) ? '✓ ' : ''}
                      {view.name}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
          {!readOnly && (
            <>
              <div className="layer-context-menu-separator" />
              <button
                className="layer-context-menu-item danger"
                onClick={() => handleDelete(contextMenu.shapeId)}
              >
                Delete
              </button>
            </>
          )}
        </div>
        );
      })()}

      {/* Layer View Manager Modal. Mounted only while open: it follows every
          shape change, which would re-render it on each frame of a drag. */}
      {isViewManagerOpen && (
        <LayerViewManager isOpen onClose={() => setIsViewManagerOpen(false)} />
      )}
    </div>
  );
}

// SVG Icons

function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <Icon
      icon={ChevronDown}
      size={14}
      strokeWidth={2}
      style={{
        transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
        transition: 'transform 0.2s ease',
      }}
    />
  );
}

// The drag / eye / eye-off / focus / lock / unlock / move / group / gear glyphs
// now come from lucide (see imports) — rendered inline via the shared Icon wrapper.
