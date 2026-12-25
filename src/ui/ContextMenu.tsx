import { Fragment, useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect, type CSSProperties } from 'react';
import { commandShortcut, getCanvasMenuCommands } from '../engine/CommandRegistry';
import { canPasteStyle, copyStyle, pasteStyle } from '../engine/copiedStyle';
import { hasCanvasClipboard, requestPasteAt } from '../engine/Engine';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { applyDefaultStyleProfile } from '../store/defaultStyleProfile';
import { useActiveDocReadOnly } from '../store/documentRegistry';
import { clampToViewport, placeFlyout } from './contextMenuUtils';
import { useSessionStore } from '../store/sessionStore';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { isGroup, isConnector, isFile, RoutingMode, GroupShape } from '../shapes/Shape';
import { isFrame } from '../shapes/frames';
import { replaceFileContents } from '../services/FileReplaceService';
import { selectConnectedChain, autoLayoutSelection, radialLayoutSelection, canRadialLayoutSelection } from '../engine/selectionLayout';
import { canFitToContent, fitSelectionToContent } from '../engine/fitToContent';
import { groupSelection } from '../engine/groupCommands';
import { canInsertInWriting, insertInWriting } from './insertInWriting';
import { nanoid } from 'nanoid';
import './ContextMenu.css';

interface ContextMenuProps {
  x: number;
  y: number;
  /** The world point under the menu: where "Paste here" and "Add … here" act (DSK-213). */
  world?: { x: number; y: number };
  onClose: () => void;
  onExport?: () => void;
  onSaveToLibrary?: () => void;
}

interface SubmenuItem {
  label: string;
  onClick: () => void;
  checked?: boolean;
  disabled?: boolean;
}

interface SubmenuProps {
  label: string;
  items: SubmenuItem[];
  onClose: () => void;
  /** Ref to the parent menu, so the submenu can measure its edges. */
  parentMenuRef: React.RefObject<HTMLDivElement>;
  /**
   * Report the parent slide-left distance. `px` is the shift while open, or
   * `null` when this submenu closes (the parent ignores a stale close from a
   * submenu that is no longer the active one).
   */
  onShiftChange: (id: string, px: number | null) => void;
}

/**
 * Submenu component for nested menu options. Self-aligns against the viewport
 * (JP-421): opens right, slides the parent left when tight, flips to the left
 * when a wide submenu still won't fit, and clamps + scrolls vertically.
 */
function Submenu({ label, items, onClose, parentMenuRef, onShiftChange }: SubmenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [contentStyle, setContentStyle] = useState<CSSProperties | undefined>(undefined);

  const handleMouseEnter = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    setIsOpen(true);
  }, []);

  const handleMouseLeave = useCallback(() => {
    timeoutRef.current = setTimeout(() => {
      setIsOpen(false);
    }, 150);
  }, []);

  const handleItemClick = useCallback((item: SubmenuItem) => {
    if (!item.disabled) {
      item.onClick();
      onClose();
    }
  }, [onClose]);

  // Position the submenu once it has rendered (so we can measure it).
  useLayoutEffect(() => {
    if (!isOpen) {
      setContentStyle(undefined);
      onShiftChange(label, null);
      return;
    }
    const content = contentRef.current;
    const item = containerRef.current;
    const parent = parentMenuRef.current;
    if (!content || !item || !parent) return;

    const itemRect = item.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    const placement = placeFlyout(
      itemRect,
      { left: parentRect.left, right: parentRect.right },
      { width: content.offsetWidth, height: content.scrollHeight },
    );

    // Position the panel with viewport coords (`fixed`) so it escapes the root
    // menu's own scroll-overflow clipping. placement.x already accounts for the
    // parent shift, so the submenu lands beside the shifted parent.
    setContentStyle({
      position: 'fixed',
      left: placement.x,
      top: placement.y,
      margin: 0,
      maxHeight: placement.maxHeight,
      overflowY: 'auto',
    });
    onShiftChange(label, placement.parentShift);
  }, [isOpen, parentMenuRef, onShiftChange, items.length, label]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className="context-menu-submenu"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {/* A tap opens it too (DSK-287): a finger has no hover to open it with.
          It opens rather than toggles, so a tap's emulated hover and its click
          don't cancel out. */}
      <div className="context-menu-item has-submenu" onClick={handleMouseEnter}>
        <span className="context-menu-label">{label}</span>
        <span className="context-menu-arrow">▶</span>
      </div>
      {isOpen && (
        <div ref={contentRef} className="context-menu-submenu-content" style={contentStyle}>
          {items.map((item, index) => (
            <button
              key={index}
              className={`context-menu-item ${item.disabled ? 'disabled' : ''}`}
              onClick={() => handleItemClick(item)}
            >
              <span className="context-menu-check">
                {item.checked ? '✓' : ''}
              </span>
              <span className="context-menu-label">{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Context menu for shape operations.
 * Shows contextual actions based on current selection.
 */
/** What "Add shape here" offers, by shape type (DSK-213). */
const ADD_HERE_SHAPES = [
  { type: 'rectangle', label: 'Rectangle' },
  { type: 'ellipse', label: 'Ellipse' },
  { type: 'diamond', label: 'Diamond' },
] as const;

export function ContextMenu({ x, y, world, onClose, onExport, onSaveToLibrary }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [adjustedPosition, setAdjustedPosition] = useState({ x, y });
  // How far the menu slides left so the open submenu has room on the right.
  // Owner-tracked so a delayed close from a previous submenu can't clobber the
  // shift the newly-hovered submenu just set.
  const [submenuShift, setSubmenuShift] = useState(0);
  const shiftOwnerRef = useRef<string | null>(null);
  const handleShiftChange = useCallback((id: string, px: number | null) => {
    if (px === null) {
      if (shiftOwnerRef.current === id) {
        shiftOwnerRef.current = null;
        setSubmenuShift(0);
      }
      return;
    }
    shiftOwnerRef.current = id;
    setSubmenuShift(px);
  }, []);
  const selectedIds = useSessionStore((state) => state.selectedIds);
  const shapes = useDocumentStore((state) => state.shapes);
  const updateShape = useDocumentStore((state) => state.updateShape);
  const select = useSessionStore((state) => state.select);
  const clearSelection = useSessionStore((state) => state.clearSelection);
  const ungroupShape = useDocumentStore((state) => state.ungroupShape);
  const deleteShapes = useDocumentStore((state) => state.deleteShapes);
  const bringToFrontMultiple = useDocumentStore((state) => state.bringToFrontMultiple);
  const sendToBackMultiple = useDocumentStore((state) => state.sendToBackMultiple);
  const getParentGroup = useDocumentStore((state) => state.getParentGroup);
  const moveShapeInHierarchy = useDocumentStore((state) => state.moveShapeInHierarchy);
  const push = useHistoryStore((state) => state.push);

  const selectedArray = Array.from(selectedIds);
  const hasSelection = selectedArray.length > 0;
  const canGroup = selectedArray.length >= 2;

  // Get selected shapes
  const selectedShapes = selectedArray.map(id => shapes[id]).filter(Boolean);
  const firstShape = selectedShapes[0];

  // Check if a single group is selected
  const singleGroupSelected = selectedArray.length === 1 &&
    firstShape && isGroup(firstShape);

  // Check if a connector is selected (for routing options)
  const hasConnector = selectedShapes.some(s => s && isConnector(s));
  const singleConnector = selectedShapes.length === 1 && firstShape && isConnector(firstShape);
  const connectorRoutingMode = singleConnector && isConnector(firstShape) ? firstShape.routingMode : undefined;

  // Check if a single FileShape is selected (for replace option)
  const singleFileSelected = selectedShapes.length === 1 && firstShape && isFile(firstShape);
  // A frame exports with what's inside it (DSK-238).
  const singleFrameSelected = selectedShapes.length === 1 && isFrame(firstShape);

  // File input ref for replace
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isReplacing, setIsReplacing] = useState(false);

  // Check lock states
  const allLocked = selectedShapes.every(s => s?.locked);
  const allPositionLocked = selectedShapes.every(s => s?.lockedPosition);
  const allSizeLocked = selectedShapes.every(s => s?.lockedSize);

  // Check if any selected shape is inside a group
  const selectedInGroup = useMemo(() => {
    return selectedArray.some(id => getParentGroup(id) !== null);
  }, [selectedArray, getParentGroup]);

  // Get all groups in the document for "Add to Group" submenu
  const availableGroups = useMemo(() => {
    const allGroups = Object.values(shapes).filter(s => isGroup(s)) as GroupShape[];
    // Filter out:
    // 1. Groups that are currently selected (can't add to itself)
    // 2. Groups that are descendants of selected shapes (would create cycle)
    return allGroups.filter(group => {
      // Can't add a shape to itself
      if (selectedArray.includes(group.id)) return false;

      // Check for cycles: can't add a group to its own descendant
      // (if any selected shape is an ancestor of this group)
      const isDescendant = (groupId: string, potentialAncestorIds: string[]): boolean => {
        for (const id of potentialAncestorIds) {
          const shape = shapes[id];
          if (shape && isGroup(shape)) {
            if (shape.childIds.includes(groupId)) return true;
            // Recursively check children
            for (const childId of shape.childIds) {
              const child = shapes[childId];
              if (child && isGroup(child)) {
                if (isDescendant(groupId, [childId])) return true;
              }
            }
          }
        }
        return false;
      };

      return !isDescendant(group.id, selectedArray);
    });
  }, [shapes, selectedArray]);

  // Adjust position to keep the menu within the viewport (single source of
  // truth — shared with the prose menu + whiteboard via clampToViewport).
  useLayoutEffect(() => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const { x: newX, y: newY } = clampToViewport(x, y, rect.width, rect.height);
    if (newX !== adjustedPosition.x || newY !== adjustedPosition.y) {
      setAdjustedPosition({ x: newX, y: newY });
    }
  }, [x, y, adjustedPosition.x, adjustedPosition.y]);

  // Close menu on click outside or escape
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      // Don't close if clicking inside the context menu
      const target = e.target as Element;
      if (target.closest('.context-menu')) return;
      onClose();
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    // Use setTimeout to avoid immediate close from the right-click event
    const timeoutId = setTimeout(() => {
      document.addEventListener('click', handleClickOutside);
      document.addEventListener('keydown', handleEscape);
    }, 0);

    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener('click', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose]);

  const handleGroup = useCallback(() => {
    groupSelection();
    onClose();
  }, [onClose]);

  const handleUngroup = useCallback(() => {
    if (singleGroupSelected && firstShape && isGroup(firstShape)) {
      push('Ungroup shapes');
      const childIds = [...firstShape.childIds];
      ungroupShape(firstShape.id);
      select(childIds);
    }
    onClose();
  }, [singleGroupSelected, firstShape, push, ungroupShape, select, onClose]);

  const handleDelete = useCallback(() => {
    if (hasSelection) {
      push('Delete shapes');
      deleteShapes(selectedArray);
      clearSelection();
    }
    onClose();
  }, [hasSelection, selectedArray, push, deleteShapes, clearSelection, onClose]);

  // Empty canvas (DSK-213): make a shape where the menu opened, as its tool
  // would (registry defaults and the default style profile), and select it.
  const addHere = useCallback(
    (type: string) => {
      if (!world) return null;
      push(type === 'text' ? 'Create text' : 'Create shape');
      const shape = applyDefaultStyleProfile(
        shapeRegistry.getHandler(type).create(new Vec2(world.x, world.y), nanoid()),
      );
      useDocumentStore.getState().addShape(shape);
      select([shape.id]);
      onClose();
      return shape.id;
    },
    [world, push, select, onClose],
  );
  const addShapeItems: SubmenuItem[] = useMemo(
    // Library shapes register at runtime: offer only what can be made now.
    () =>
      ADD_HERE_SHAPES.filter(({ type }) => shapeRegistry.hasHandler(type)).map(({ type, label }) => ({
        label,
        onClick: () => addHere(type),
      })),
    [addHere],
  );
  const canvasCommands = useMemo(() => getCanvasMenuCommands(), []);
  // Followed while the menu is open, not read once as it opens: if the document
  // turns read-only meanwhile, the editing items go at once.
  const readOnly = useActiveDocReadOnly();

  // JP-305 Slice D: expand to the connected chain, and auto-layout the
  // selection. Both delegate to the shared selectionLayout actions so the
  // menu, command palette, and keyboard shortcuts stay in lockstep.
  const handleSelectConnected = useCallback(() => {
    selectConnectedChain();
    onClose();
  }, [onClose]);

  // Radial also works from one shape: its connected group goes around it.
  const canRadial = canRadialLayoutSelection();
  const autoLayoutItems: SubmenuItem[] = useMemo(
    () => [
      ...(canGroup
        ? [
            { label: 'Top to bottom', onClick: () => { autoLayoutSelection('TB'); onClose(); } },
            { label: 'Left to right', onClick: () => { autoLayoutSelection('LR'); onClose(); } },
          ]
        : []),
      ...(canRadial ? [{ label: 'Radial', onClick: () => { radialLayoutSelection(); onClose(); } }] : []),
    ],
    [onClose, canGroup, canRadial],
  );

  const handleBringToFront = useCallback(() => {
    if (hasSelection) {
      push('Bring to front');
      bringToFrontMultiple(selectedArray);
    }
    onClose();
  }, [hasSelection, selectedArray, push, bringToFrontMultiple, onClose]);

  const handleSendToBack = useCallback(() => {
    if (hasSelection) {
      push('Send to back');
      sendToBackMultiple(selectedArray);
    }
    onClose();
  }, [hasSelection, selectedArray, push, sendToBackMultiple, onClose]);

  const handleExport = useCallback(() => {
    if (hasSelection && onExport) {
      onExport();
    }
    onClose();
  }, [hasSelection, onExport, onClose]);

  const handleSaveToLibrary = useCallback(() => {
    if (hasSelection && onSaveToLibrary) {
      onSaveToLibrary();
    }
    onClose();
  }, [hasSelection, onSaveToLibrary, onClose]);

  // Routing submenu items
  const routingItems: SubmenuItem[] = [
    {
      label: 'Straight',
      checked: connectorRoutingMode === 'straight',
      onClick: () => {
        push('Change routing mode');
        selectedShapes.forEach(s => {
          if (s && isConnector(s)) {
            // Clear bends when going straight (mirrors the property panel).
            updateShape(s.id, { routingMode: 'straight' as RoutingMode, waypoints: [] });
          }
        });
      },
    },
    {
      label: 'Orthogonal',
      checked: connectorRoutingMode === 'orthogonal',
      onClick: () => {
        push('Change routing mode');
        selectedShapes.forEach(s => {
          if (s && isConnector(s)) {
            updateShape(s.id, { routingMode: 'orthogonal' as RoutingMode });
          }
        });
      },
    },
    {
      label: 'Curved',
      checked: connectorRoutingMode === 'curved',
      onClick: () => {
        push('Change routing mode');
        selectedShapes.forEach(s => {
          if (s && isConnector(s)) {
            updateShape(s.id, { routingMode: 'curved' as RoutingMode });
          }
        });
      },
    },
  ];

  // Lock submenu items
  const lockItems: SubmenuItem[] = [
    {
      label: 'Lock Position',
      checked: allPositionLocked,
      onClick: () => {
        push(allPositionLocked ? 'Unlock position' : 'Lock position');
        selectedShapes.forEach(s => {
          if (s) {
            updateShape(s.id, { lockedPosition: !allPositionLocked });
          }
        });
      },
    },
    {
      label: 'Lock Size',
      checked: allSizeLocked,
      onClick: () => {
        push(allSizeLocked ? 'Unlock size' : 'Lock size');
        selectedShapes.forEach(s => {
          if (s) {
            updateShape(s.id, { lockedSize: !allSizeLocked });
          }
        });
      },
    },
    {
      label: 'Lock All',
      checked: allLocked,
      onClick: () => {
        push(allLocked ? 'Unlock shape' : 'Lock shape');
        selectedShapes.forEach(s => {
          if (s) {
            updateShape(s.id, { locked: !allLocked });
          }
        });
      },
    },
  ];

  // Add to Group submenu items
  const addToGroupItems: SubmenuItem[] = availableGroups.map(group => ({
    label: group.name || `Group ${group.id.slice(0, 6)}`,
    onClick: () => {
      push('Add to group');
      selectedArray.forEach(id => {
        moveShapeInHierarchy(id, group.id, 0);
      });
    },
  }));

  // Handle remove from group
  const handleRemoveFromGroup = useCallback(() => {
    push('Remove from group');
    selectedArray.forEach(id => {
      moveShapeInHierarchy(id, null);
    });
    onClose();
  }, [selectedArray, push, moveShapeInHierarchy, onClose]);

  // Handle replace file
  const handleReplaceFileClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleReplaceFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file || !firstShape) return;

      setIsReplacing(true);
      try {
        await replaceFileContents(firstShape.id, file);
      } finally {
        setIsReplacing(false);
        onClose();
        // Reset file input
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }
    },
    [firstShape, onClose]
  );

  const pasteHere = world && !readOnly && (
    <button
      className="context-menu-item"
      disabled={!hasCanvasClipboard()}
      onClick={() => {
        requestPasteAt(world);
        onClose();
      }}
    >
      <span className="context-menu-label">Paste here</span>
      <span className="context-menu-shortcut">{commandShortcut('edit.paste')}</span>
    </button>
  );

  // What a selection's menu offers that only reads: in the full menu, and in
  // the read-only one.
  const selectConnectedItem = (
    <button className="context-menu-item" onClick={handleSelectConnected}>
      <span className="context-menu-label">Select connected</span>
      <span className="context-menu-shortcut">{commandShortcut('arrange.selectConnected')}</span>
    </button>
  );
  const copyStyleItem = (
    <button className="context-menu-item" onClick={() => { copyStyle(); onClose(); }}>
      <span className="context-menu-label">Copy style</span>
      <span className="context-menu-shortcut">{commandShortcut('edit.copyStyle')}</span>
    </button>
  );
  const saveToLibraryItem = onSaveToLibrary && (
    <button className="context-menu-item" onClick={handleSaveToLibrary}>
      <span className="context-menu-label">Save to Library...</span>
    </button>
  );
  const exportItem = onExport && (
    <button className="context-menu-item" onClick={handleExport}>
      <span className="context-menu-label">{singleFrameSelected ? 'Export Frame...' : 'Export Selection...'}</span>
    </button>
  );

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: adjustedPosition.x - submenuShift, top: adjustedPosition.y }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Grouping changes the document: an editable one only. */}
      {!readOnly && (
        <>
          {canGroup && (
            <button className="context-menu-item" onClick={handleGroup}>
              <span className="context-menu-label">Group</span>
              <span className="context-menu-shortcut">{commandShortcut('edit.group')}</span>
            </button>
          )}

          {singleGroupSelected && (
            <button className="context-menu-item" onClick={handleUngroup}>
              <span className="context-menu-label">Ungroup</span>
              <span className="context-menu-shortcut">{commandShortcut('edit.ungroup')}</span>
            </button>
          )}

          {canInsertInWriting() && (
            <button className="context-menu-item" onClick={() => { void insertInWriting(); onClose(); }}>
              <span className="context-menu-label">Insert in writing</span>
            </button>
          )}

          {/* Add to Group submenu - show when groups exist and shapes are selected */}
          {hasSelection && availableGroups.length > 0 && (
            <Submenu label="Add to Group" items={addToGroupItems} onClose={onClose} parentMenuRef={menuRef} onShiftChange={handleShiftChange} />
          )}

          {/* Remove from Group - show when selected shapes are in a group */}
          {hasSelection && selectedInGroup && (
            <button className="context-menu-item" onClick={handleRemoveFromGroup}>
              <span className="context-menu-label">Remove from Group</span>
            </button>
          )}

          {(canGroup || singleGroupSelected || (hasSelection && availableGroups.length > 0) || selectedInGroup) && hasSelection && (
            <div className="context-menu-separator" />
          )}
        </>
      )}

      {/* A read-only document (the read-only gate): a selection can be read,
          copied and exported, and nothing else (Select all reaches here). */}
      {hasSelection && readOnly && (
        <>
          {selectConnectedItem}
          <div className="context-menu-separator" />
          {copyStyleItem}
          {(saveToLibraryItem || exportItem) && <div className="context-menu-separator" />}
          {saveToLibraryItem}
          {exportItem}
        </>
      )}

      {hasSelection && !readOnly && (
        <>
          {selectConnectedItem}
          {(canGroup || canRadial) && <Submenu label="Auto-layout" items={autoLayoutItems} onClose={onClose} parentMenuRef={menuRef} onShiftChange={handleShiftChange} />}
          {canFitToContent() && (
            <button className="context-menu-item" onClick={() => { fitSelectionToContent(); onClose(); }}>
              <span className="context-menu-label">Fit to content</span>
            </button>
          )}

          <div className="context-menu-separator" />

          <button className="context-menu-item" onClick={handleBringToFront}>
            <span className="context-menu-label">Bring to Front</span>
          </button>
          <button className="context-menu-item" onClick={handleSendToBack}>
            <span className="context-menu-label">Send to Back</span>
          </button>

          <div className="context-menu-separator" />

          {/* Also here: a swimlane or a boundary takes every right-click inside it. */}
          {pasteHere}
          {copyStyleItem}
          <button className="context-menu-item" disabled={!canPasteStyle()} onClick={() => { pasteStyle(); onClose(); }}>
            <span className="context-menu-label">Paste style</span>
            <span className="context-menu-shortcut">{commandShortcut('edit.pasteStyle')}</span>
          </button>

          <div className="context-menu-separator" />

          {/* Connector Routing submenu */}
          {hasConnector && (
            <Submenu label="Routing" items={routingItems} onClose={onClose} parentMenuRef={menuRef} onShiftChange={handleShiftChange} />
          )}

          {/* Lock submenu */}
          <Submenu label="Lock" items={lockItems} onClose={onClose} parentMenuRef={menuRef} onShiftChange={handleShiftChange} />

          <div className="context-menu-separator" />

          {saveToLibraryItem}
          {exportItem}
          {singleFileSelected && (
            <button
              className="context-menu-item"
              onClick={handleReplaceFileClick}
              disabled={isReplacing}
            >
              <span className="context-menu-label">
                {isReplacing ? 'Replacing...' : 'Replace File...'}
              </span>
            </button>
          )}
          {/* Hidden file input for replace */}
          <input
            ref={fileInputRef}
            type="file"
            style={{ display: 'none' }}
            onChange={handleReplaceFile}
          />
          {(onSaveToLibrary || onExport || singleFileSelected) && <div className="context-menu-separator" />}
          <button className="context-menu-item danger" onClick={handleDelete}>
            <span className="context-menu-label">Delete</span>
            <span className="context-menu-shortcut">{commandShortcut('edit.delete')}</span>
          </button>
        </>
      )}

      {/* Empty canvas (DSK-213): what can be done where the menu opened, then
          the canvas commands the registry offers here, with their shortcuts. */}
      {!hasSelection && (
        <>
          {world && !readOnly && (
            <>
              {pasteHere}
              <button
                className="context-menu-item"
                onClick={() => {
                  const id = addHere('text');
                  if (id) useSessionStore.getState().startTextEdit(id);
                }}
              >
                <span className="context-menu-label">Add text here</span>
              </button>
              <Submenu label="Add shape here" items={addShapeItems} onClose={onClose} parentMenuRef={menuRef} onShiftChange={handleShiftChange} />
              <div className="context-menu-separator" />
            </>
          )}
          {canvasCommands.map((command, index) => (
            <Fragment key={command.id}>
              {index > 0 && command.category !== canvasCommands[index - 1]!.category && (
                <div className="context-menu-separator" />
              )}
              <button
                className="context-menu-item"
                disabled={command.canExecute ? !command.canExecute() : false}
                onClick={() => {
                  command.execute();
                  onClose();
                }}
              >
                <span className="context-menu-label">{command.label}</span>
                {command.shortcut && <span className="context-menu-shortcut">{command.shortcut}</span>}
              </button>
            </Fragment>
          ))}
        </>
      )}
    </div>
  );
}
