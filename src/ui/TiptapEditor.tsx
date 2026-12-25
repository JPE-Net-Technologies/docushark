/**
 * TiptapEditor component - Core rich text editor wrapper.
 *
 * Uses Tiptap (ProseMirror) for rich text editing with:
 * - Headings (H1-H6)
 * - Bold, italic, underline, strikethrough, inline code
 * - Text color and highlight
 * - Subscript and superscript
 * - Bullet and numbered lists
 * - Horizontal rules
 * - Images with resize handles (stored in IndexedDB with blob:// URLs)
 * - Tables with styling
 * - Task lists
 * - LaTeX equations (inline and block)
 * - Embedded groups from canvas
 */

import { PaperModeExtension } from '../tiptap/PaperModeExtension';
import { useEffect, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { resetEditorHistory } from '../tiptap/resetEditorHistory';
import Placeholder from '@tiptap/extension-placeholder';
import { Table } from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Underline from '@tiptap/extension-underline';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import Highlight from '@tiptap/extension-highlight';
import TextStyle from '@tiptap/extension-text-style';
import Color from '@tiptap/extension-color';
import TextAlign from '@tiptap/extension-text-align';
import Link from '@tiptap/extension-link';
import { useRichTextStore } from '../store/richTextStore';
import { useActiveDocReadOnly } from '../store/documentRegistry';
import { useActivePageMirror } from '../store/richTextPagesStore';
import { EmbeddedGroup } from '../tiptap/EmbeddedGroupExtension';
import { ResizableImage } from '../tiptap/ResizableImageExtension';
import { MathInline, MathBlock } from '../tiptap/LatexExtension';
import { CitationInline, Bibliography } from '../tiptap/CitationExtension';
import { CitationSuggestion } from '../tiptap/CitationSuggestion';
import { FieldRef } from '../tiptap/FieldExtension';
import { FileRef } from '../tiptap/FileRefExtension';
import { FieldSuggestion } from '../tiptap/FieldSuggestion';
import { SlashMenu } from '../tiptap/SlashMenu';
import { Callout } from '../tiptap/CalloutExtension';
import { CodeBlock } from '../tiptap/CodeBlockExtension';
import { Figure, Figcaption } from '../tiptap/FigureExtension';
import { Gallery } from '../tiptap/GalleryExtension';
import type { EditorView } from '@tiptap/pm/view';
import type { Slice } from '@tiptap/pm/model';
import { device } from '../platform/device';
import { handleProseFileDrop } from '../tiptap/proseDropGuard';
import {
  handleProseImageDrop,
  handleProsePaste,
  notePlainPasteShortcut,
  transformPastedProseHtml,
} from '../tiptap/clipboard/prosePaste';
import { upgradeCopiedImages } from '../tiptap/clipboard/proseCopy';
import { PastePlaceholder } from '../tiptap/clipboard/PastePlaceholder';
import { isProjectionTransaction } from '../tiptap/proseProjection';
import { CodeBlockKeymap } from '../tiptap/CodeBlockKeymap';
import { SpellcheckExtension } from '../tiptap/SpellcheckExtension';
import { CaretExtension } from '../tiptap/CaretExtension';
import { BlockId } from '../tiptap/BlockIdExtension';
import { TableSelection } from '../tiptap/TableSelectionExtension';
import { TableKeymap } from '../tiptap/TableKeymap';
import { TableCellSelect } from '../tiptap/TableCellSelect';
import { useProseEditorChrome } from './useProseEditorChrome';
import { resolveBlobImagesIn } from './proseBlobImages';
import { registerProseSchema } from '../collaboration/proseSchema';
import 'katex/dist/katex.min.css';
import './TiptapEditor.css';

// `blob://<hash>` rich-text images resolve through the shared blobResolver:
// it returns directly-loadable URLs (`data:`/`http(s):`) unchanged, and for
// blob refs it checks the one content-addressed object-URL cache, then local
// IndexedDB, then downloads from the relay/R2 on a miss — so images embedded on
// another device render here too (JP-129), not just thumbnails.

/**
 * Non-StarterKit prose extensions (nodes/marks/behaviors), shared between the
 * local editor in this file and `CollaborativeProseEditor` — which composes
 * them with a **history-disabled** StarterKit + the Collaboration extension.
 * Keep this the single source of truth so both editors render identically.
 */
export const sharedProseExtensions = [
  CodeBlockKeymap,
  SpellcheckExtension,
  CaretExtension,
  // Durable block ids (JP-432 Pillar C): global `id` attr on the addressable
  // text leaves + the local-edit mint sweep. Mirrors the relay's BLOCK_ATTRS
  // id rows — see BlockIdExtension.ts for the strip/mint invariants.
  BlockId,
  Placeholder.configure({
    placeholder: 'Start writing your document...',
  }),
  ResizableImage.configure({
    inline: false,
    allowBase64: true,
    HTMLAttributes: {
      class: 'tiptap-image',
    },
  }),
  // Text styling
  TextStyle,
  Color,
  Highlight.configure({
    multicolor: true,
  }),
  Underline,
  Subscript,
  Superscript,
  TextAlign.configure({
    types: ['heading', 'paragraph'],
    alignments: ['left', 'center', 'right', 'justify'],
  }),
  Link.configure({
    openOnClick: false,
    autolink: true,
    linkOnPaste: true,
    HTMLAttributes: { class: 'tiptap-link', rel: 'noopener noreferrer' },
    protocols: ['http', 'https', 'mailto', 'docushark'],
  }),
  // Tables
  Table.configure({
    resizable: true,
    // Narrow the column-resize hot-zone (default 5px each side of a boundary).
    // That band hijacks a drag that should start a cell selection into a column
    // resize — the root cause of "click in the middle / multi-cell selection
    // near-impossible" (JP-416 item 1). Keep it grabbable, just precise.
    handleWidth: 4,
    // Render the `.tableWrapper` in non-editable mode too, so the read-only
    // `ProsePreview` also gets the lateral-scroll container + marquee anchor.
    renderWrapper: true,
    HTMLAttributes: {
      class: 'tiptap-table',
    },
  }),
  // Word-like Tab navigation in tables (next/prev cell; Tab in the last cell
  // appends a row). No nodes/marks, so the shared schema + collab are unaffected.
  TableKeymap,
  // Cross-cell drag → CellSelection even when the drag starts inside cell text
  // (position-based, immune to the pinned-target quirk). No nodes/marks.
  TableCellSelect,
  TableRow,
  TableCell.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        backgroundColor: {
          default: null,
          parseHTML: element => element.style.backgroundColor || null,
          renderHTML: attributes => {
            if (!attributes['backgroundColor']) {
              return {};
            }
            return {
              style: `background-color: ${attributes['backgroundColor']}`,
            };
          },
        },
        // Per-column text alignment (JP-416). Stored on the cell, rendered as a
        // `text-align` style (Tiptap merges it with backgroundColor's style), so
        // it round-trips through getHTML.
        align: {
          default: null,
          parseHTML: element => element.style.textAlign || null,
          renderHTML: attributes => {
            if (!attributes['align']) {
              return {};
            }
            return {
              style: `text-align: ${attributes['align']}`,
            };
          },
        },
      };
    },
  }),
  TableHeader.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        backgroundColor: {
          default: null,
          parseHTML: element => element.style.backgroundColor || null,
          renderHTML: attributes => {
            if (!attributes['backgroundColor']) {
              return {};
            }
            return {
              style: `background-color: ${attributes['backgroundColor']}`,
            };
          },
        },
        // Per-column text alignment (JP-416). Stored on the cell, rendered as a
        // `text-align` style (Tiptap merges it with backgroundColor's style), so
        // it round-trips through getHTML.
        align: {
          default: null,
          parseHTML: element => element.style.textAlign || null,
          renderHTML: attributes => {
            if (!attributes['align']) {
              return {};
            }
            return {
              style: `text-align: ${attributes['align']}`,
            };
          },
        },
        // Header cells expose a `scope` for screen readers + clean PDF/HTML
        // export (JP-416). Defaults to `col` (the header-row case insertTable
        // creates); round-trips via the attribute so it survives save/load.
        scope: {
          default: 'col',
          parseHTML: element => element.getAttribute('scope') || 'col',
          renderHTML: attributes => ({ scope: attributes['scope'] || 'col' }),
        },
      };
    },
  }),
  // Task lists
  TaskList.configure({
    HTMLAttributes: {
      class: 'tiptap-task-list',
    },
  }),
  TaskItem.configure({
    nested: true,
    HTMLAttributes: {
      class: 'tiptap-task-item',
    },
  }),
  // LaTeX/Math
  MathInline,
  MathBlock,
  // Citations (JP-89): inline cite + bibliography block, rendered from referenceStore
  CitationInline,
  Bibliography,
  // `@`-trigger inline citation autocomplete (must follow CitationInline — it
  // inserts that node). No nodes/marks of its own, so the shared schema is
  // unaffected (safe for the headless `registerProseSchema` below + collab).
  CitationSuggestion,
  // Document Fields (Phase 3): inline `{{name}}` value, painted from fieldStore.
  // Atom node (clean <span data-field data-name data-label> serialization) +
  // its `{{`-trigger picker — same rails as CitationInline + CitationSuggestion,
  // so the headless schema + collab are unaffected. FieldSuggestion must follow
  // FieldRef (it inserts that node).
  FieldRef,
  FileRef,
  FieldSuggestion,
  // `/`-trigger command palette. Inserts existing nodes (no nodes/marks of its
  // own), so the shared schema + collab are unaffected — like CitationSuggestion.
  SlashMenu,
  // Callout/admonition blocks (note/tip/warning/danger). Plain structural node
  // (sync parse/render, no nodeView), so the headless schema + collab are
  // unaffected — it serializes as a clean <div data-callout data-variant>.
  Callout,
  // Syntax-highlighted code block (lowlight) with a language selector + copy
  // button. Replaces StarterKit's codeBlock (disabled below + in the collab
  // editor); same node name + serialization, so existing docs are unaffected.
  CodeBlock,
  // Figure + caption: wraps an image with an editable caption (opt-in; bare
  // images still parse as plain image nodes, so no migration). Numbering is
  // deferred to the Phase 4 doc-outline work.
  Figure,
  Figcaption,
  // Image gallery (grid/row) holding multiple images; inserted via multi-upload.
  Gallery,
  EmbeddedGroup,
  // Stroke-marquee overlay for the active multi-cell (CellSelection) — a single
  // crisp outline around the selected rectangle instead of the flat per-cell
  // fill (JP-416 item 1). No nodes/marks, so the shared schema + collab are
  // unaffected; inert outside a CellSelection.
  TableSelection,
  // Holds the place of pasted image files while they're stored (DSK-208). A
  // decoration, so the shared schema + collab are unaffected.
  PastePlaceholder,
];

/**
 * ProseMirror-level editor props shared by both prose editors — the `editorProps`
 * twin of [`sharedProseExtensions`] (JP-496).
 *
 * `sharedProseExtensions` exists so the two editors' node and mark sets cannot
 * drift. `editorProps` never got the same treatment: each editor declared its
 * own `attributes` / `handlePaste` / `handleDrop`, and they were identical only
 * because JP-495 happened to change both by hand. The next handler added to one
 * would be silently absent from the other — and the collaborative editor, where
 * a missed guard costs more, is the one more easily forgotten.
 *
 * These are the props with no per-editor variation. An editor needing extra
 * behaviour spreads this and adds to it, rather than restating the common set.
 */
/**
 * Where the editor keeps the caret when it scrolls it into view (DSK-197).
 *
 * On a touch screen the selection handles hang below the selected line (Android
 * draws them there), and the bottom of the writing area meets the mobile
 * formatting bar. With ProseMirror's defaults (scroll once the caret is off the
 * edge, then leave it 5px inside) a line selected at the bottom put its handles
 * under the bar, whose buttons took the drag. On touch, start scrolling 48px
 * before the bottom edge and leave the caret that far up. A mouse keeps the
 * defaults. Exported for its test; the editors use it through
 * `sharedProseEditorProps`.
 */
export function proseScrollProps(touch: boolean) {
  if (!touch) return {};
  const edges = { top: 16, right: 0, bottom: 48, left: 0 };
  return { scrollMargin: edges, scrollThreshold: edges };
}

export const sharedProseEditorProps = {
  attributes: {
    class: 'tiptap-prose',
  },
  // Paste (DSK-208): Word and Google Docs markup tidied before the parse, a paste
  // whose images need storing held until they're stored, image files (a
  // screenshot) inserted, and a bare DOI resolved into a citation. See
  // `tiptap/clipboard/prosePaste.ts`.
  transformPastedHTML: (html: string, view: EditorView) => transformPastedProseHtml(html, view),
  handlePaste: (view: EditorView, event: ClipboardEvent, slice: Slice) => handleProsePaste(view, event, slice),
  // Copy and cut keep the editor's own clipboard data, then follow it with a
  // copy whose stored images other apps can load. Mod+Shift+V marks the next
  // paste as plain text (DSK-208).
  handleDOMEvents: {
    keydown: (view: EditorView, event: KeyboardEvent) => {
      notePlainPasteShortcut(view, event);
      return false;
    },
    copy: (view: EditorView) => {
      upgradeCopiedImages(view);
      return false;
    },
    cut: (view: EditorView) => {
      upgradeCopiedImages(view);
      return false;
    },
  },
  // Swallow file drops — the browser's default is to navigate away to the
  // dropped file, discarding unsaved editor state (JP-495). Content dropped from
  // outside has its images stored, as a paste does (DSK-208).
  handleDrop: (view: EditorView, event: Event, slice: Slice, moved: boolean) =>
    handleProseFileDrop(view, event as DragEvent) || handleProseImageDrop(view, event as DragEvent, slice, moved),
  // Keep a touch selection's handles clear of the bottom bar (DSK-197). The
  // pointer type is read once, at load.
  ...proseScrollProps(device.isTouch()),
} as const;

/**
 * The editor's content, in the wrapper that lets it fill the page (DSK-197).
 *
 * EditorContent renders ProseMirror inside an unclassed div, so the editor's
 * `min-height: 100%` resolved against an auto-height parent and the editable
 * area was only as tall as its text: a tap or click on the empty page below a
 * short document did nothing. Every prose surface renders this, so none can
 * drift back to a bare EditorContent (`proseEditorPropsParity.test.ts`).
 */
export function ProseEditorContent({ editor }: { editor: Editor | null }) {
  return <EditorContent editor={editor} className="tiptap-editor-content" />;
}

/**
 * The local (non-collaborative) editor's full extension set: StarterKit (with
 * its built-in history) plus the shared prose extensions. Also reused by
 * `generateJSON` for PDF export.
 */
export const extensions = [
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    // bulletList, orderedList, horizontalRule, bold, italic, code, strike,
    // blockquote are enabled by default.
    // codeBlock is replaced by the lowlight CodeBlock in sharedProseExtensions.
    codeBlock: false,
  }),
  ...sharedProseExtensions,
];

// Register this schema for headless/programmatic prose writes (JP-193). It lives
// here, in the lazily-loaded prose chunk, so the heavy tiptap/katex/nspell stack
// stays out of the main bundle. History on/off and the Collaboration plugin add
// no nodes/marks, so this schema matches `CollaborativeProseEditor`'s exactly.
registerProseSchema(getSchema(extensions));

export interface TiptapEditorProps {
  /** Optional class name */
  className?: string;
  /** Callback when editor instance is ready (or destroyed) */
  onEditorReady?: (editor: Editor | null) => void;
}

import type { Editor } from '@tiptap/core';

export function TiptapEditor({ className, onEditorReady }: TiptapEditorProps) {
  const content = useRichTextStore((state) => state.content);
  const setContent = useRichTextStore((state) => state.setContent);
  const setContentSilently = useRichTextStore((state) => state.setContentSilently);
  // JP-370: a view-only (shared, demoted) doc is non-editable. Local docs
  // always resolve to false, so this is a no-op outside the shared-cloud path.
  // JP-415: a mirror page is read-only for everyone — this editor always hosts
  // the ACTIVE page, so the active page's provenance is the right key (e.g. a
  // workspace doc opened offline, where the collab editor isn't mounted).
  const docReadOnly = useActiveDocReadOnly();
  const activeMirror = useActivePageMirror();
  const readOnly = docReadOnly || activeMirror !== null;
  // Edits made here that the store hasn't got yet. Until it has, what it holds
  // is older than the editor, and isn't put back in it.
  const unsent = useRef(0);

  const editor = useEditor({
    // Paper Mode's page breaks are view-only decorations, so they stay out of
    // the shared list `generateJSON` parses with (DSK-48).
    extensions: [...extensions, PaperModeExtension],
    content: content.content,
    editable: !readOnly,
    onUpdate: ({ editor, transaction }) => {
      // Nothing changed: `setEditable` emits `update` with an empty transaction
      // when the document turns read-only or back. Mirroring it would mark the
      // prose changed, and autosave would save a document nobody edited.
      if (!transaction.docChanged) return;
      // Defer the Zustand write so it doesn't run inside Tiptap's
      // transaction dispatch (which itself is wrapped in flushSync under
      // @tiptap/react), avoiding "flushSync was called from inside a
      // lifecycle method" warnings in React 18.
      //
      // A *projection* transaction (a prose-helper caching derived content —
      // JP-89) must mirror silently: it updates content but must not flip dirty
      // or schedule a save. Capture the flag now; the deferred microtask escapes
      // the synchronous `withAutoSaveSuppressed` window, so meta-gating (not
      // suppression) is what keeps it silent.
      const silent = isProjectionTransaction(transaction);
      const json = editor.getJSON();
      unsent.current += 1;
      queueMicrotask(() => {
        unsent.current -= 1; // First: a store listener that throws must not leave it up.
        (silent ? setContentSilently : setContent)(json);
      });
    },
    editorProps: sharedProseEditorProps,
  });

  // Shared editor chrome: right-click formatting menu, spellcheck popover,
  // custom-dictionary loader, inline-link handling (heading anchors on for the
  // local multi-page editor), and blob:// image resolution.
  const { onContextMenu, overlay } = useProseEditorChrome(editor, { headingAnchors: true });

  // Update editor content when loaded from document.
  // setContent dispatches a Tiptap transaction that synchronously mounts
  // ReactNodeViews via flushSync; running it inside the effect's commit
  // phase trips React's "flushSync called from inside a lifecycle method"
  // warning. Defer the whole swap to a microtask so the dispatch happens
  // after React's commit.
  useEffect(() => {
    if (!editor || !content.content || unsent.current > 0) return;
    const newContent = content.content;
    const currentContent = JSON.stringify(editor.getJSON());
    if (currentContent === JSON.stringify(newContent)) return;

    queueMicrotask(() => {
      // Asked again: this may have been queued while React drew an edit, before it was counted.
      if (editor.isDestroyed || unsent.current > 0) return;
      editor.commands.setContent(newContent);
      // Drop history so the "load document" transaction can never be
      // undone, and so any leftover entries from a previously-loaded
      // document don't leak across (DSK-201).
      resetEditorHistory(editor);

      // Resolve blob:// images after content is set (slight delay for DOM
      // update); on-update resolution is handled by useProseEditorChrome.
      requestAnimationFrame(() => void resolveBlobImagesIn(editor.view.dom));
    });
  }, [editor, content.content]);

  // Expose editor instance via callback for parent to provide context
  useEffect(() => {
    if (editor && onEditorReady) {
      onEditorReady(editor);
    }
    return () => {
      if (onEditorReady) {
        onEditorReady(null);
      }
    };
  }, [editor, onEditorReady]);

  // JP-370: react to in-place permission flips without remounting the editor.
  useEffect(() => {
    editor?.setEditable(!readOnly);
  }, [editor, readOnly]);

  return (
    <div className={`tiptap-editor ${className ?? ''}`} onContextMenu={onContextMenu}>
      <ProseEditorContent editor={editor} />
      {overlay}
    </div>
  );
}

/**
 * Get the current Tiptap editor instance.
 * @deprecated Use useTiptapEditor() hook from TiptapEditorContext instead.
 * Kept for non-component callers (e.g., PDFExportDialog).
 */
export function getTiptapEditor() {
  return (window as unknown as { __tiptapEditor?: ReturnType<typeof useEditor> }).__tiptapEditor;
}
