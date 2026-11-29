/**
 * DocumentEditorContextMenu - Context menu for the rich text editor.
 *
 * Provides options for:
 * - Spelling: on a misspelled word, its suggestions and Add to dictionary head
 *   the menu (DSK-213; this replaced a separate spelling popover)
 * - Links: on a link, Open, Edit and Remove act on that link (DSK-213)
 * - Text formatting (bold, italic, underline, strikethrough, code)
 * - Lists (bullet, numbered, task)
 * - Headings (H1-H6, paragraph)
 * - Insert: what "/" inserts, from the slash registry (DSK-213)
 * - Block quote
 * - Table operations (when in table)
 * - Inserting embedded groups from the canvas
 */

import { Fragment, useEffect, useCallback, useState, useRef, useMemo, useLayoutEffect, type CSSProperties } from 'react';
import { formatCombo } from '../engine/keybindings';
import { createPortal } from 'react-dom';
import { clampToViewport, placeFlyout } from './contextMenuUtils';
import type { Editor } from '@tiptap/core';
import {
  ChevronLeft,
  ChevronRight,
  ImageUp,
  Trash2,
  Type,
  Heading,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  List,
  ListOrdered,
  ListTodo,
  TextQuote,
  Table,
  Shapes,
  Bold,
  Italic,
  Underline,
  Strikethrough,
  Code,
  Subscript,
  Superscript,
  RemoveFormatting,
  Pilcrow,
  ArrowUpToLine,
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Rows3,
  Columns3,
  TableCellsMerge,
  TableCellsSplit,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Scissors,
  Copy,
  ClipboardCopy,
  ClipboardPaste,
  ClipboardType,
  FileText,
  Hash,
  BookPlus,
  SpellCheck,
  ExternalLink,
  Link,
  Unlink,
  SquarePlus,
} from 'lucide-react';
import { useDocumentStore } from '../store/documentStore';
import { Icon } from './icons';
import { IMAGE_FILE_ACCEPT } from './proseImageUpload';
import { replaceSelectedImageWithFile, selectedImage } from './proseImageActions';
import { copySelection, pasteFromClipboard, type CopyFormat } from '../tiptap/clipboard/proseCopy';
import { useNotificationStore } from '../store/notificationStore';
import * as cmd from './editorCommands';
import { SpellcheckService } from '../services/SpellcheckService';
import { addToDictionary, replaceMisspelling } from './proseSpelling';
import { INSERT_COMMANDS, INSERT_GROUPS } from '../tiptap/slashCommands';
import { availableGroups, groupDisplayName, matchGroups } from './embeddedGroups';
import './DocumentEditorContextMenu.css';

/** Suggestions offered for a misspelled word, best first. */
const MAX_SUGGESTIONS = 5;

export interface DocumentEditorContextMenuProps {
  /** X position in viewport */
  x: number;
  /** Y position in viewport */
  y: number;
  /** Close callback */
  onClose: () => void;
  /** Tiptap editor instance */
  editor: Editor | null;
  /** The misspelled word that was right-clicked: its fixes head the menu. */
  misspelling?: { word: string; range: { from: number; to: number } } | undefined;
  /**
   * With System spellcheck, a word was right-clicked: the menu's head says the
   * browser's own suggestions are a Shift+right-click away (DSK-92).
   */
  browserSpelling?: boolean | undefined;
  /** The link that was right-clicked: its href, and a position inside it. */
  link?: { href: string; pos: number } | undefined;
  /** Opens the link dialog on the (already selected) link. */
  onEditLink?: (() => void) | undefined;
  /** Follows a link the way a click on it does. */
  onOpenLink?: ((href: string) => void) | undefined;
}

/** Heading-level glyphs, indexed by `level - 1`. */
const HEADING_ICONS = [Heading1, Heading2, Heading3, Heading4, Heading5, Heading6] as const;

/** Submenu caret — a small muted chevron shown on items that open a submenu. */
function SubmenuArrow() {
  return (
    <span className="doc-editor-context-menu-arrow">
      <Icon icon={ChevronRight} size={14} />
    </span>
  );
}

export function DocumentEditorContextMenu({
  x,
  y,
  onClose,
  editor,
  misspelling,
  browserSpelling,
  link,
  onEditLink,
  onOpenLink,
}: DocumentEditorContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [activeSubmenu, setActiveSubmenu] = useState<'copyAs' | 'format' | 'heading' | 'list' | 'insert' | 'table' | 'group' | null>(null);
  // JP-421: self-aligning submenu placement (viewport coords + height cap), and
  // how far the root menu slides left to make room for the open submenu.
  const [submenuPlacement, setSubmenuPlacement] = useState({ x: 0, y: 0, maxHeight: 0 });
  const [parentShift, setParentShift] = useState(0);
  const submenuAnchorRef = useRef<DOMRect | null>(null);
  const [rootPos, setRootPos] = useState({ x, y });
  const [searchQuery, setSearchQuery] = useState('');

  // Get groups from document store
  const shapes = useDocumentStore((state) => state.shapes);
  const shapeOrder = useDocumentStore((state) => state.shapeOrder);
  const groups = availableGroups(shapes, shapeOrder);

  // Check if cursor is in a table
  const isInTable = editor?.isActive('table') ?? false;

  // Image selection (a NodeSelection on an image) → image actions. If the image
  // is inside a gallery, also offer reordering. Shared with the phone bar.
  const imageMenu = useMemo(() => (editor ? selectedImage(editor.state) : null), [editor]);

  // A misspelled word's fixes (DSK-213), through the helpers the phone bar uses.
  const suggestions = useMemo(
    () => (misspelling ? SpellcheckService.suggest(misspelling.word).slice(0, MAX_SUGGESTIONS) : []),
    [misspelling],
  );

  // Clipboard (DSK-208). This menu replaces the browser's, so it carries Cut,
  // Copy and Paste, plus the formats the keyboard can't choose.
  const hasSelection = !!editor && !editor.state.selection.empty;
  const handleCopy = useCallback(
    (format: CopyFormat, cut = false) => {
      if (!editor || editor.state.selection.empty) return;
      copySelection(editor, format, { cut });
      if (!cut) editor.commands.focus();
      onClose();
    },
    [editor, onClose],
  );
  const handlePaste = useCallback(
    (plain: boolean) => {
      if (!editor) return;
      onClose();
      void pasteFromClipboard(editor, { plain }).then((outcome) => {
        if (outcome !== 'blocked') return;
        const keys = formatCombo(plain ? 'Mod+Shift+V' : 'Mod+V');
        useNotificationStore.getState().info(`This browser only lets the keyboard paste here. Press ${keys}.`);
      });
    },
    [editor, onClose],
  );

  // Get group display name
  // Filter groups based on search query
  const filteredGroups = useMemo(() => matchGroups(groups, searchQuery), [groups, searchQuery]);

  // Close on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const isInMenu = menuRef.current?.contains(target);
      const isInSubmenu = submenuRef.current?.contains(target);

      if (!isInMenu && !isInSubmenu) {
        onClose();
      }
    };

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (activeSubmenu) {
          setActiveSubmenu(null);
          setSearchQuery('');
        } else {
          onClose();
        }
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [onClose, activeSubmenu]);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
      }
    };
  }, []);

  // Focus search input when group submenu opens
  useEffect(() => {
    if (activeSubmenu === 'group' && searchInputRef.current) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
    }
  }, [activeSubmenu]);

  // Clamp the root menu to the viewport using its measured size (shared helper).
  useLayoutEffect(() => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const clamped = clampToViewport(x, y, rect.width, rect.height);
    setRootPos((prev) => (prev.x === clamped.x && prev.y === clamped.y ? prev : clamped));
  }, [x, y]);

  // Position the submenu once it has mounted, so we can measure it and
  // self-align against the viewport (flip / shift parent / clamp + scroll).
  useLayoutEffect(() => {
    if (!activeSubmenu) {
      setParentShift(0);
      return;
    }
    const submenu = submenuRef.current;
    const root = menuRef.current;
    const anchor = submenuAnchorRef.current;
    if (!submenu || !root || !anchor) return;
    const rootRect = root.getBoundingClientRect();
    const placement = placeFlyout(
      anchor,
      { left: rootRect.left, right: rootRect.right },
      { width: submenu.offsetWidth, height: submenu.scrollHeight },
    );
    setSubmenuPlacement({ x: placement.x, y: placement.y, maxHeight: placement.maxHeight });
    setParentShift(placement.parentShift);
  }, [activeSubmenu]);

  const submenuStyle: CSSProperties = {
    left: submenuPlacement.x,
    top: submenuPlacement.y,
    maxHeight: submenuPlacement.maxHeight || undefined,
    overflowY: 'auto',
  };

  // Handle inserting an embedded group
  const handleInsertGroup = useCallback(
    (groupId: string, groupName: string | undefined) => {
      if (!editor) return;

      // Only pass groupName if it's defined
      const attrs: { groupId: string; groupName?: string } = { groupId };
      if (groupName !== undefined) {
        attrs.groupName = groupName;
      }
      editor.chain().focus().insertEmbeddedGroup(attrs).run();
      onClose();
    },
    [editor, onClose]
  );

  // Replace image: open the file picker (keeps the menu mounted so the hidden
  // input survives until the file is chosen). The image NodeSelection persists
  // in editor state across the picker, so the swap targets the right node.
  const handleReplaceImageClick = useCallback(() => {
    replaceInputRef.current?.click();
  }, []);

  const handleReplaceImageSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !editor) {
        onClose();
        return;
      }
      try {
        await replaceSelectedImageWithFile(editor, file);
      } catch (err) {
        console.error('Failed to replace image:', err);
      } finally {
        onClose();
      }
    },
    [editor, onClose]
  );

  // Generic submenu hover handler. Capture the anchor rect; the actual position
  // is computed in a layout effect once the submenu has mounted and measured.
  const handleSubmenuEnter = useCallback(
    (submenu: typeof activeSubmenu, e: React.MouseEvent<HTMLDivElement>) => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }

      submenuAnchorRef.current = e.currentTarget.getBoundingClientRect();
      setActiveSubmenu(submenu);
    },
    []
  );

  const handleMenuItemLeave = useCallback(() => {
    hoverTimeoutRef.current = setTimeout(() => {
      setActiveSubmenu(null);
      setSearchQuery('');
    }, 150);
  }, []);

  const handleSubmenuHover = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
      hoverTimeoutRef.current = null;
    }
  }, []);

  const handleSubmenuLeave = useCallback(() => {
    hoverTimeoutRef.current = setTimeout(() => {
      setActiveSubmenu(null);
      setSearchQuery('');
    }, 150);
  }, []);

  return createPortal(
    <>
      <div
        ref={menuRef}
        className="doc-editor-context-menu"
        style={{
          left: rootPos.x - parentShift,
          top: rootPos.y,
        }}
      >
        {/* Spelling (DSK-213): the word's fixes first, as a spellchecker's menu does. */}
        {misspelling && editor && (
          <>
            {suggestions.length === 0 ? (
              <div className="doc-editor-context-menu-item disabled">
                <span className="doc-editor-context-menu-icon" />
                <span className="doc-editor-context-menu-label">No suggestions</span>
              </div>
            ) : (
              suggestions.map((suggestion) => (
                <div
                  key={suggestion}
                  className="doc-editor-context-menu-item doc-editor-context-menu-suggestion"
                  onClick={() => {
                    replaceMisspelling(editor, misspelling.range, suggestion);
                    onClose();
                  }}
                >
                  <span className="doc-editor-context-menu-icon" />
                  <span className="doc-editor-context-menu-label">{suggestion}</span>
                </div>
              ))
            )}
            <div
              className="doc-editor-context-menu-item"
              onClick={() => {
                addToDictionary(editor, misspelling.word);
                onClose();
              }}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={BookPlus} /></span>
              <span className="doc-editor-context-menu-label">Add to dictionary</span>
            </div>
            <div className="doc-editor-context-menu-divider" />
          </>
        )}

        {/* System spellcheck (DSK-92): the browser underlines, and only its own
            menu holds the suggestions. */}
        {browserSpelling && (
          <>
            <div className="doc-editor-context-menu-item disabled">
              <span className="doc-editor-context-menu-icon"><Icon icon={SpellCheck} /></span>
              <span className="doc-editor-context-menu-label">Browser spelling suggestions</span>
              <span className="doc-editor-context-menu-shortcut">Shift+right-click</span>
            </div>
            <div className="doc-editor-context-menu-divider" />
          </>
        )}

        {/* The link that was right-clicked (DSK-213). */}
        {link && editor && (
          <>
            {onOpenLink && (
              <div
                className="doc-editor-context-menu-item"
                onClick={() => {
                  onOpenLink(link.href);
                  onClose();
                }}
              >
                <span className="doc-editor-context-menu-icon"><Icon icon={ExternalLink} /></span>
                <span className="doc-editor-context-menu-label">Open link</span>
              </div>
            )}
            {onEditLink && (
              <div
                className="doc-editor-context-menu-item"
                onClick={() => {
                  cmd.selectLinkAt(editor, link.pos);
                  onClose();
                  onEditLink();
                }}
              >
                <span className="doc-editor-context-menu-icon"><Icon icon={Link} /></span>
                <span className="doc-editor-context-menu-label">Edit link…</span>
              </div>
            )}
            <div
              className="doc-editor-context-menu-item"
              onClick={() => {
                cmd.removeLinkAt(editor, link.pos);
                onClose();
              }}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={Unlink} /></span>
              <span className="doc-editor-context-menu-label">Remove link</span>
            </div>
            <div className="doc-editor-context-menu-divider" />
          </>
        )}

        {/* Image actions (when an image node is selected) */}
        {/* Clipboard (DSK-208) */}
        <div
          className={`doc-editor-context-menu-item ${hasSelection ? '' : 'disabled'}`}
          onClick={() => handleCopy('rich', true)}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={Scissors} /></span>
          <span className="doc-editor-context-menu-label">Cut</span>
          <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+X')}</span>
        </div>
        <div
          className={`doc-editor-context-menu-item ${hasSelection ? '' : 'disabled'}`}
          onClick={() => handleCopy('rich')}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={Copy} /></span>
          <span className="doc-editor-context-menu-label">Copy</span>
          <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+C')}</span>
        </div>
        <div
          className={`doc-editor-context-menu-item ${hasSelection ? 'has-submenu' : 'disabled'}`}
          onMouseEnter={(e) => hasSelection && handleSubmenuEnter('copyAs', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={ClipboardCopy} /></span>
          <span className="doc-editor-context-menu-label">Copy as</span>
          <SubmenuArrow />
        </div>
        <div className="doc-editor-context-menu-item" onClick={() => handlePaste(false)}>
          <span className="doc-editor-context-menu-icon"><Icon icon={ClipboardPaste} /></span>
          <span className="doc-editor-context-menu-label">Paste</span>
          <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+V')}</span>
        </div>
        <div className="doc-editor-context-menu-item" onClick={() => handlePaste(true)}>
          <span className="doc-editor-context-menu-icon"><Icon icon={ClipboardType} /></span>
          <span className="doc-editor-context-menu-label">Paste without formatting</span>
          <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+Shift+V')}</span>
        </div>
        <div className="doc-editor-context-menu-divider" />

        {imageMenu && (
          <>
            {imageMenu.inGallery && (
              <>
                <div
                  className={`doc-editor-context-menu-item ${imageMenu.canLeft ? '' : 'disabled'}`}
                  onClick={() => {
                    if (editor && imageMenu.canLeft) editor.commands.moveGalleryImage(-1);
                    onClose();
                  }}
                >
                  <span className="doc-editor-context-menu-icon"><Icon icon={ChevronLeft} /></span>
                  <span className="doc-editor-context-menu-label">Move image left</span>
                  <span className="doc-editor-context-menu-shortcut">←</span>
                </div>
                <div
                  className={`doc-editor-context-menu-item ${imageMenu.canRight ? '' : 'disabled'}`}
                  onClick={() => {
                    if (editor && imageMenu.canRight) editor.commands.moveGalleryImage(1);
                    onClose();
                  }}
                >
                  <span className="doc-editor-context-menu-icon"><Icon icon={ChevronRight} /></span>
                  <span className="doc-editor-context-menu-label">Move image right</span>
                  <span className="doc-editor-context-menu-shortcut">→</span>
                </div>
              </>
            )}
            <div
              className="doc-editor-context-menu-item"
              onClick={handleReplaceImageClick}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={ImageUp} /></span>
              <span className="doc-editor-context-menu-label">Replace image…</span>
            </div>
            <div
              className="doc-editor-context-menu-item danger"
              onClick={() => {
                if (editor) editor.commands.removeSelectedImage();
                onClose();
              }}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={Trash2} /></span>
              <span className="doc-editor-context-menu-label">Remove image</span>
              <span className="doc-editor-context-menu-shortcut">⌫</span>
            </div>
            <input
              ref={replaceInputRef}
              type="file"
              accept={IMAGE_FILE_ACCEPT}
              onChange={handleReplaceImageSelect}
              style={{ display: 'none' }}
              aria-hidden="true"
              tabIndex={-1}
            />
            <div className="doc-editor-context-menu-divider" />
          </>
        )}

        {/* Format submenu */}
        <div
          className="doc-editor-context-menu-item has-submenu"
          onMouseEnter={(e) => handleSubmenuEnter('format', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={Type} /></span>
          <span className="doc-editor-context-menu-label">Format</span>
          <SubmenuArrow />
        </div>

        {/* Heading submenu */}
        <div
          className="doc-editor-context-menu-item has-submenu"
          onMouseEnter={(e) => handleSubmenuEnter('heading', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={Heading} /></span>
          <span className="doc-editor-context-menu-label">Heading</span>
          <SubmenuArrow />
        </div>

        {/* List submenu */}
        <div
          className="doc-editor-context-menu-item has-submenu"
          onMouseEnter={(e) => handleSubmenuEnter('list', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={List} /></span>
          <span className="doc-editor-context-menu-label">List</span>
          <SubmenuArrow />
        </div>

        {/* Insert submenu: what "/" inserts (DSK-213) */}
        <div
          className="doc-editor-context-menu-item has-submenu"
          onMouseEnter={(e) => handleSubmenuEnter('insert', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={SquarePlus} /></span>
          <span className="doc-editor-context-menu-label">Insert</span>
          <SubmenuArrow />
        </div>

        <div className="doc-editor-context-menu-divider" />

        {/* Block quote */}
        <div
          className={`doc-editor-context-menu-item ${editor?.isActive('blockquote') ? 'active' : ''}`}
          onClick={() => {
            if (editor) cmd.toggleBlockquote(editor);
            onClose();
          }}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={TextQuote} /></span>
          <span className="doc-editor-context-menu-label">Block Quote</span>
        </div>

        {/* Table submenu - only when in table */}
        {isInTable && (
          <>
            <div className="doc-editor-context-menu-divider" />
            <div
              className="doc-editor-context-menu-item has-submenu"
              onMouseEnter={(e) => handleSubmenuEnter('table', e)}
              onMouseLeave={handleMenuItemLeave}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={Table} /></span>
              <span className="doc-editor-context-menu-label">Table</span>
              <SubmenuArrow />
            </div>
          </>
        )}

        <div className="doc-editor-context-menu-divider" />

        {/* Insert Group option with submenu */}
        <div
          className={`doc-editor-context-menu-item ${groups.length === 0 ? 'disabled' : 'has-submenu'}`}
          onMouseEnter={(e) => groups.length > 0 && handleSubmenuEnter('group', e)}
          onMouseLeave={handleMenuItemLeave}
        >
          <span className="doc-editor-context-menu-icon"><Icon icon={Shapes} /></span>
          <span className="doc-editor-context-menu-label">Insert Group</span>
          {groups.length > 0 && <SubmenuArrow />}
          {groups.length === 0 && (
            <span className="doc-editor-context-menu-hint">No groups</span>
          )}
        </div>
      </div>

      {/* Format submenu */}
      {activeSubmenu === 'copyAs' && hasSelection && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div className="doc-editor-context-menu-item" onClick={() => handleCopy('plain')}>
            <span className="doc-editor-context-menu-icon"><Icon icon={FileText} /></span>
            <span className="doc-editor-context-menu-label">Plain text</span>
          </div>
          <div className="doc-editor-context-menu-item" onClick={() => handleCopy('markdown')}>
            <span className="doc-editor-context-menu-icon"><Icon icon={Hash} /></span>
            <span className="doc-editor-context-menu-label">Markdown</span>
          </div>
        </div>
      )}

      {activeSubmenu === 'insert' && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          {INSERT_GROUPS.map((group, index) => (
            <Fragment key={group}>
              {index > 0 && <div className="doc-editor-context-menu-divider" />}
              {/* This menu lists the groups in its own Insert Group (DSK-206). */}
              {INSERT_COMMANDS.filter((command) => command.group === group && command.id !== 'group').map((command) => (
                <div
                  key={command.id}
                  className="doc-editor-context-menu-item"
                  onClick={() => {
                    if (editor) command.run(editor);
                    onClose();
                  }}
                >
                  <span className="doc-editor-context-menu-icon"><Icon icon={command.icon} /></span>
                  <span className="doc-editor-context-menu-label">{command.title}</span>
                </div>
              ))}
            </Fragment>
          ))}
        </div>
      )}

      {activeSubmenu === 'format' && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('bold') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleBold(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Bold} /></span>
            <span className="doc-editor-context-menu-label">Bold</span>
            <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+B')}</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('italic') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleItalic(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Italic} /></span>
            <span className="doc-editor-context-menu-label">Italic</span>
            <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+I')}</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('underline') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleUnderline(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Underline} /></span>
            <span className="doc-editor-context-menu-label">Underline</span>
            <span className="doc-editor-context-menu-shortcut">{formatCombo('Mod+U')}</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('strike') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleStrike(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Strikethrough} /></span>
            <span className="doc-editor-context-menu-label">Strikethrough</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('code') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleCode(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Code} /></span>
            <span className="doc-editor-context-menu-label">Code</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('subscript') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleSubscript(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Subscript} /></span>
            <span className="doc-editor-context-menu-label">Subscript</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('superscript') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleSuperscript(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Superscript} /></span>
            <span className="doc-editor-context-menu-label">Superscript</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.clearFormatting(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={RemoveFormatting} /></span>
            <span className="doc-editor-context-menu-label">Clear Formatting</span>
          </div>
        </div>
      )}

      {/* Heading submenu */}
      {activeSubmenu === 'heading' && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('paragraph') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.setParagraph(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Pilcrow} /></span>
            <span className="doc-editor-context-menu-label">Text</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          {([1, 2, 3, 4, 5, 6] as const).map((level) => (
            <div
              key={level}
              className={`doc-editor-context-menu-item ${editor?.isActive('heading', { level }) ? 'active' : ''}`}
              onClick={() => { if (editor) cmd.setHeading(editor, level); onClose(); }}
            >
              <span className="doc-editor-context-menu-icon"><Icon icon={HEADING_ICONS[level - 1]!} /></span>
              <span className="doc-editor-context-menu-label">Heading {level}</span>
            </div>
          ))}
        </div>
      )}

      {/* List submenu */}
      {activeSubmenu === 'list' && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('bulletList') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleBulletList(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={List} /></span>
            <span className="doc-editor-context-menu-label">Bullet List</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('orderedList') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleOrderedList(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ListOrdered} /></span>
            <span className="doc-editor-context-menu-label">Numbered List</span>
          </div>
          <div
            className={`doc-editor-context-menu-item ${editor?.isActive('taskList') ? 'active' : ''}`}
            onClick={() => { if (editor) cmd.toggleTaskList(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ListTodo} /></span>
            <span className="doc-editor-context-menu-label">Task List</span>
          </div>
        </div>
      )}

      {/* Table submenu */}
      {activeSubmenu === 'table' && isInTable && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.selectRow(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Rows3} /></span>
            <span className="doc-editor-context-menu-label">Select Row</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.selectColumn(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Columns3} /></span>
            <span className="doc-editor-context-menu-label">Select Column</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.selectAllCells(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Table} /></span>
            <span className="doc-editor-context-menu-label">Select All Cells</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.addRowBefore(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowUpToLine} /></span>
            <span className="doc-editor-context-menu-label">Insert Row Above</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.addRowAfter(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowDownToLine} /></span>
            <span className="doc-editor-context-menu-label">Insert Row Below</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.addColumnBefore(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowLeftToLine} /></span>
            <span className="doc-editor-context-menu-label">Insert Column Left</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.addColumnAfter(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowRightToLine} /></span>
            <span className="doc-editor-context-menu-label">Insert Column Right</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.moveColumnLeft(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowLeft} /></span>
            <span className="doc-editor-context-menu-label">Move Column Left</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.moveColumnRight(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowRight} /></span>
            <span className="doc-editor-context-menu-label">Move Column Right</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.moveRowUp(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowUp} /></span>
            <span className="doc-editor-context-menu-label">Move Row Up</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.moveRowDown(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={ArrowDown} /></span>
            <span className="doc-editor-context-menu-label">Move Row Down</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.deleteRow(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Rows3} /></span>
            <span className="doc-editor-context-menu-label">Delete Row</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.deleteColumn(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Columns3} /></span>
            <span className="doc-editor-context-menu-label">Delete Column</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.toggleHeaderRow(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Rows3} /></span>
            <span className="doc-editor-context-menu-label">Toggle Header Row</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.toggleHeaderColumn(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Columns3} /></span>
            <span className="doc-editor-context-menu-label">Toggle Header Column</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.mergeCells(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={TableCellsMerge} /></span>
            <span className="doc-editor-context-menu-label">Merge Cells</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.splitCell(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={TableCellsSplit} /></span>
            <span className="doc-editor-context-menu-label">Split Cell</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.setCellAlign(editor, 'left'); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={AlignLeft} /></span>
            <span className="doc-editor-context-menu-label">Align Left</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.setCellAlign(editor, 'center'); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={AlignCenter} /></span>
            <span className="doc-editor-context-menu-label">Align Center</span>
          </div>
          <div
            className="doc-editor-context-menu-item"
            onClick={() => { if (editor) cmd.setCellAlign(editor, 'right'); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={AlignRight} /></span>
            <span className="doc-editor-context-menu-label">Align Right</span>
          </div>
          <div className="doc-editor-context-menu-divider" />
          <div
            className="doc-editor-context-menu-item danger"
            onClick={() => { if (editor) cmd.deleteTable(editor); onClose(); }}
          >
            <span className="doc-editor-context-menu-icon"><Icon icon={Trash2} /></span>
            <span className="doc-editor-context-menu-label">Delete Table</span>
          </div>
        </div>
      )}

      {/* Group submenu */}
      {activeSubmenu === 'group' && groups.length > 0 && (
        <div
          ref={submenuRef}
          className="doc-editor-context-submenu"
          style={submenuStyle}
          onMouseEnter={handleSubmenuHover}
          onMouseLeave={handleSubmenuLeave}
        >
          <div className="doc-editor-submenu-search">
            <input
              ref={searchInputRef}
              type="text"
              className="doc-editor-submenu-search-input"
              placeholder="Search groups..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClick={(e) => e.stopPropagation()}
            />
          </div>
          <div className="doc-editor-submenu-list">
            {filteredGroups.length === 0 ? (
              <div className="doc-editor-context-menu-item disabled">
                <span className="doc-editor-context-menu-label">No matching groups</span>
              </div>
            ) : (
              filteredGroups.map((group) => (
                <div
                  key={group.id}
                  className="doc-editor-context-menu-item"
                  onClick={() => handleInsertGroup(group.id, group.name || group.label)}
                >
                  {group.layerColor && (
                    <span
                      className="doc-editor-context-menu-color"
                      style={{ backgroundColor: group.layerColor }}
                    />
                  )}
                  <span className="doc-editor-context-menu-label">
                    {groupDisplayName(group)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>,
    document.body
  );
}
