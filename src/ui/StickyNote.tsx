/**
 * StickyNote component for the whiteboard.
 *
 * Features:
 * - Draggable within whiteboard bounds
 * - Resizable via corner handle
 * - Customizable color via color picker with presets + recent colors
 * - contentEditable with formatting toolbar (bold, italic, underline)
 * - Keyboard shortcuts: Ctrl+B, Ctrl+I, Ctrl+U
 * - Markdown-style list shortcut: "* " creates a bullet item
 * - Delete button
 * - Read-only (the document can't be edited here): shown as it is, with no
 *   toolbar, no resize handle, no dragging and no typing
 */

import React, { useRef, useState, useCallback, useEffect } from 'react';
import { formatCombo } from '../engine/keybindings';
import { useWhiteboardStore } from '../store/whiteboardStore';
import { isActiveDocReadOnly } from '../store/documentRegistry';
import { useColorPaletteStore } from '../store/colorPaletteStore';
import { NOTE_PRESET_COLORS } from '../types/Whiteboard';
import { getContrastColor, darken } from '../utils/color';
import { sanitizeNoteHtml } from '../utils/sanitizeHtml';
import { followProseLink } from './useProseLinkClicks';
import './StickyNote.css';
import { beginPointerDrag, followPointerDrag } from './pointerDrag';

interface StickyNoteProps {
  id: string;
  /** The document can't be edited here (the read-only gate). */
  readOnly?: boolean;
}

/**
 * Execute a formatting command and track active state.
 * Uses document.execCommand (still supported in all browsers).
 * TODO: Migrate to Selection/Range API for richer formatting (links, highlights).
 */
function execFormat(command: string): void {
  document.execCommand(command, false);
}

/**
 * Check if a formatting command is currently active in the selection.
 */
function isFormatActive(command: string): boolean {
  return document.queryCommandState(command);
}

export const StickyNote: React.FC<StickyNoteProps> = ({ id, readOnly = false }) => {
  const note = useWhiteboardStore((state) => {
    const board = state.activeBoardId ? state.boards[state.activeBoardId] : undefined;
    return board?.notes[id];
  });
  const moveNote = useWhiteboardStore((state) => state.moveNote);
  const resizeNote = useWhiteboardStore((state) => state.resizeNote);
  const deleteNote = useWhiteboardStore((state) => state.deleteNote);
  const setNoteColor = useWhiteboardStore((state) => state.setNoteColor);
  const setNoteContent = useWhiteboardStore((state) => state.setNoteContent);
  const bringToFront = useWhiteboardStore((state) => state.bringToFront);
  const addRecentColor = useColorPaletteStore((state) => state.addRecentColor);
  const recentColors = useColorPaletteStore((state) => state.recentColors);

  const contentRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [formatState, setFormatState] = useState({ bold: false, italic: false, underline: false });
  const [isDeleteArmed, setIsDeleteArmed] = useState(false);
  /** The stored text that's on screen, shown or typed here. */
  const onScreen = useRef('');
  const deleteConfirmTimeoutRef = useRef<number | null>(null);

  // Show the stored text, and newer text that arrives from elsewhere: the next
  // letter typed here would otherwise put the old text back. It comes with the
  // document, so only what a note may hold is shown.
  const content = note?.content ?? '';
  useEffect(() => {
    const element = contentRef.current;
    if (!element) {
      // The note is gone, and what was on screen with it.
      onScreen.current = '';
      return;
    }
    if (content === onScreen.current) return;
    onScreen.current = content;
    element.innerHTML = sanitizeNoteHtml(content);
    if (element.contains(document.activeElement)) {
      // Replacing the text moved the caret to the start.
      const selection = window.getSelection();
      selection?.selectAllChildren(element);
      selection?.collapseToEnd();
    }
  }, [content]);

  // Update formatting state when selection changes
  const updateFormatState = useCallback(() => {
    setFormatState({
      bold: isFormatActive('bold'),
      italic: isFormatActive('italic'),
      underline: isFormatActive('underline'),
    });
  }, []);

  useEffect(() => {
    return () => {
      if (deleteConfirmTimeoutRef.current !== null) {
        window.clearTimeout(deleteConfirmTimeoutRef.current);
      }
    };
  }, []);

  // Track editing focus
  const handleContentFocus = useCallback(() => {
    setIsEditing(true);
    updateFormatState();
  }, [updateFormatState]);

  const handleContentBlur = useCallback(() => {
    setIsEditing(false);
  }, []);

  const handleMouseDown = useCallback(
    (e: React.PointerEvent) => {
      if (readOnly || e.button !== 0) return;

      const target = e.target as HTMLElement;
      if (target.closest('.note-controls')) return;
      if (target.closest('.note-format-btn')) return;
      if (target.closest('.note-resize-handle')) return;
      if (target.closest('.note-color-picker')) return;
      if (target.closest('.note-content')) return;
      if (!note) return;

      if (!beginPointerDrag(e)) return;
      e.stopPropagation();
      setIsDragging(true);
      setDragStart({ x: e.clientX - note.x, y: e.clientY - note.y });
      bringToFront(id);
    },
    [id, note, bringToFront, readOnly]
  );

  const handleResizeMouseDown = useCallback(
    (e: React.PointerEvent) => {
      if (!beginPointerDrag(e)) return;
      e.stopPropagation();
      setIsResizing(true);
      setDragStart({ x: e.clientX, y: e.clientY });
    },
    []
  );

  useEffect(() => {
    if (!note || (!isDragging && !isResizing)) return;

    const handleMouseMove = (e: PointerEvent) => {
      // A drag or resize under way when the document turns read-only stops
      // writing there.
      if (isActiveDocReadOnly()) return;
      if (isDragging) {
        const newX = e.clientX - dragStart.x;
        const newY = e.clientY - dragStart.y;
        moveNote(id, Math.max(0, newX), Math.max(0, newY));
      } else if (isResizing) {
        const deltaX = e.clientX - dragStart.x;
        const deltaY = e.clientY - dragStart.y;
        const newWidth = note.width + deltaX;
        const newHeight = note.height + deltaY;
        resizeNote(id, newWidth, newHeight);
        setDragStart({ x: e.clientX, y: e.clientY });
      }
    };

    const handleMouseUp = () => {
      setIsDragging(false);
      setIsResizing(false);
    };

    return followPointerDrag(handleMouseMove, handleMouseUp);
  }, [isDragging, isResizing, dragStart, id, note, moveNote, resizeNote]);

  const handleContentChange = useCallback(() => {
    if (contentRef.current) {
      onScreen.current = contentRef.current.innerHTML;
      setNoteContent(id, onScreen.current);
    }
  }, [id, setNoteContent]);

  const handleDelete = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!isDeleteArmed) {
        setIsDeleteArmed(true);
        if (deleteConfirmTimeoutRef.current !== null) {
          window.clearTimeout(deleteConfirmTimeoutRef.current);
        }
        deleteConfirmTimeoutRef.current = window.setTimeout(() => {
          setIsDeleteArmed(false);
          deleteConfirmTimeoutRef.current = null;
        }, 1800);
        return;
      }

      if (deleteConfirmTimeoutRef.current !== null) {
        window.clearTimeout(deleteConfirmTimeoutRef.current);
        deleteConfirmTimeoutRef.current = null;
      }
      setIsDeleteArmed(false);
      deleteNote(id);
    },
    [id, deleteNote, isDeleteArmed]
  );

  const handleColorChange = useCallback(
    (color: string) => {
      setNoteColor(id, color);
      addRecentColor(color);
      setShowColorPicker(false);
    },
    [id, setNoteColor, addRecentColor]
  );

  // Formatting toolbar button handler
  const handleFormat = useCallback(
    (command: string, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      contentRef.current?.focus();
      execFormat(command);
      updateFormatState();
      handleContentChange();
    },
    [updateFormatState, handleContentChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (e.key === 'b') {
          e.preventDefault();
          execFormat('bold');
          updateFormatState();
        } else if (e.key === 'i') {
          e.preventDefault();
          execFormat('italic');
          updateFormatState();
        } else if (e.key === 'u') {
          e.preventDefault();
          execFormat('underline');
          updateFormatState();
        }
      }
    },
    [updateFormatState]
  );

  if (!note) return null;

  const borderColor = darken(note.color, 15);
  const textColor = getContrastColor(note.color);

  const noteClasses = [
    'sticky-note',
    isDragging ? 'is-dragging' : '',
    isResizing ? 'is-resizing' : '',
    isEditing ? 'is-editing' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const isToolbarActive = isDragging || isResizing || isEditing || showColorPicker || isDeleteArmed;

  return (
    <div
      className={noteClasses}
      style={{
        left: note.x,
        top: note.y,
        width: note.width,
        height: note.height,
        zIndex: note.zIndex,
        '--note-bg': note.color,
        '--note-border': borderColor,
        '--note-text': textColor,
      } as React.CSSProperties}
      onPointerDown={handleMouseDown}
    >
      {/* Unified toolbar: drag handle + formatting + color + delete */}
      {!readOnly && (
        <div className={`note-toolbar ${isToolbarActive ? 'is-active' : ''}`}>
          <div className="note-toolbar-left">
            <button
              className={`note-format-btn note-format-btn-bold ${formatState.bold ? 'active' : ''}`}
              onMouseDown={(e) => handleFormat('bold', e)}
              title={`Bold (${formatCombo('Mod+B')})`}
            >
              B
            </button>
            <button
              className={`note-format-btn note-format-btn-italic ${formatState.italic ? 'active' : ''}`}
              onMouseDown={(e) => handleFormat('italic', e)}
              title={`Italic (${formatCombo('Mod+I')})`}
            >
              I
            </button>
            <button
              className={`note-format-btn note-format-btn-underline ${formatState.underline ? 'active' : ''}`}
              onMouseDown={(e) => handleFormat('underline', e)}
              title={`Underline (${formatCombo('Mod+U')})`}
            >
              U
            </button>
          </div>
          <div className="note-controls">
            {/* Color picker */}
            <div className="note-color-picker">
              <button
                className="note-color-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowColorPicker(!showColorPicker);
                }}
                style={{ backgroundColor: note.color }}
                title="Change color"
              />
              {showColorPicker && (
                <div className="note-color-dropdown">
                  <div className="note-color-grid">
                    {NOTE_PRESET_COLORS.map((c) => (
                      <button
                        key={c}
                        className={`note-color-swatch ${c === note.color ? 'selected' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleColorChange(c);
                        }}
                        style={{ backgroundColor: c }}
                        title={c}
                      />
                    ))}
                  </div>
                  {recentColors.length > 0 && (
                    <>
                      <div className="note-color-section-label">Recent</div>
                      <div className="note-color-grid">
                        {recentColors.map((c) => (
                          <button
                            key={c}
                            className={`note-color-swatch ${c === note.color ? 'selected' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleColorChange(c);
                            }}
                            style={{ backgroundColor: c }}
                            title={c}
                          />
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
            {/* Delete button */}
            <button
              className={`note-delete-btn ${isDeleteArmed ? 'confirming' : ''}`}
              onClick={handleDelete}
              title={isDeleteArmed ? 'Click again to confirm delete' : 'Delete note (click twice)'}
              aria-label={isDeleteArmed ? 'Confirm delete note' : 'Delete note'}
            >
              {isDeleteArmed ? '✓' : '×'}
            </button>
          </div>
        </div>
      )}

      {/* Content area */}
      <div
        ref={contentRef}
        className="note-content"
        contentEditable={!readOnly}
        suppressContentEditableWarning
        onKeyDown={handleKeyDown}
        onKeyUp={updateFormatState}
        onMouseUp={updateFormatState}
        onInput={handleContentChange}
        onFocus={handleContentFocus}
        onBlur={handleContentBlur}
        onClick={(e) => {
          e.stopPropagation();
          // While it can't be edited, a link opens as one in the writing does: beside the document, not in its place.
          // `href` is the address the browser would go to, however it was written.
          const link = readOnly ? (e.target as Element).closest('a') : null;
          if (link && !/^\s*#/.test(link.getAttribute('href') ?? '') && followProseLink(link.href)) e.preventDefault();
        }}
      />

      {/* Resize handle */}
      {!readOnly && (
        <div
          className="note-resize-handle"
          onPointerDown={handleResizeMouseDown}
        />
      )}
    </div>
  );
};
