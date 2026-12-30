/**
 * DocumentEditorPanel - Container panel for the rich text editor.
 *
 * Contains:
 * - A slim header, in the docked layouts and in full screen: the page's name,
 *   full screen, and Hide editor (DSK-263). The pages themselves are in the
 *   page strip under the top bar.
 * - Formatting toolbar
 * - Tiptap editor
 */

import { useEffect, useRef, useCallback, useMemo, useState, type CSSProperties } from 'react';
import { Maximize2, Minimize2, PanelLeftClose, PanelRightClose } from 'lucide-react';
import { Icon } from './icons';
import type { Editor, JSONContent } from '@tiptap/core';
import { resetEditorHistory } from '../tiptap/resetEditorHistory';
import { useDocumentNaming } from './useDocumentNaming';
import { useProseStats } from './useProseStats';
import { DocumentEditorToolbar } from './DocumentEditorToolbar';
import { MobileProseToolbar } from './mobile/MobileProseToolbar';
import { ProseSelectionBubble } from './ProseSelectionBubble';
import { SlashUiHost } from './SlashUiHost';
import { useMobileAdaptation } from './layout/useMobileAdaptation';
import { useActivePanelState } from './layout/useLayout';
import { pageLabel } from './pages/pageLabel';
import { useProsePageHeadings } from './pages/useProsePageHeadings';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useKeyboardInset } from './mobile/useKeyboardInset';
import { TiptapEditor } from './TiptapEditor';
import { resolveBlobImagesIn } from './proseBlobImages';
import { TiptapEditorProvider } from './TiptapEditorContext';
import { setActiveProseEditor } from './activeProseEditor';
import { useRichTextPagesStore, initializeRichTextPages } from '../store/richTextPagesStore';
import { onGoingOnAs, useBeingMade } from '../store/beingMade';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { useRichTextStore } from '../store/richTextStore';
import { useSessionStore } from '../store/sessionStore';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { usePresenceStore } from '../store/presenceStore';
import { shouldFlushMountedPage, shouldPersistLeavingPage } from './proseLeavingPageGuard';
import { registerPreSaveFlush } from '../store/preSaveFlush';
import { CollaborativeProseEditor } from './CollaborativeProseEditor';
import { ProseErrorBoundary } from './ProseErrorBoundary';
import { ProsePreview } from './ProsePreview';
import { RICH_TEXT_VERSION } from '../types/RichText';
import { usePaperModeActive } from '../paper/usePaperMode';
import { usePaperLayout, usePaperOptions } from '../paper/usePaperLayout';
import { paperCssVariables } from '../paper/paperLayout';
import { CODE_FONT } from '../fonts/catalogue';
import { pdfFontFor } from '../utils/pdfExport/fonts';
import { isEscapeForMenuAbove } from './components/escapeLayers';
import './DocumentEditorPanel.css';
import '../paper/paper-mode.css';

/**
 * Restore a scroll container to `target`, retrying across frames.
 *
 * Tiptap reports `scrollHeight` in stages while it paints, and for a relay doc
 * the collab editor's Yjs content can hydrate a few frames after mount — so a
 * single `scrollTop =` often lands short. Retry until the target is reachable
 * (capped), and abort the instant the user scrolls so we never fight live
 * input. `onDone` runs when finished or cancelled (the caller clears its
 * in-progress guard there). Shared by the local page-switch path and the
 * relay-doc remount path.
 */
function restoreScrollTop(el: HTMLElement, target: number, onDone: () => void): void {
  let attempts = 0;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
  };
  el.addEventListener('wheel', cancel, { once: true, passive: true });
  el.addEventListener('touchmove', cancel, { once: true, passive: true });
  el.addEventListener('keydown', cancel, { once: true });
  const cleanup = () => {
    el.removeEventListener('wheel', cancel);
    el.removeEventListener('touchmove', cancel);
    el.removeEventListener('keydown', cancel);
    onDone();
  };
  const tryRestore = () => {
    if (cancelled) {
      cleanup();
      return;
    }
    el.scrollTop = target;
    attempts++;
    if (el.scrollTop < target - 1 && attempts < 30) {
      requestAnimationFrame(tryRestore);
    } else {
      cleanup();
    }
  };
  requestAnimationFrame(tryRestore);
}

export interface DocumentEditorPanelProps {
  /** Optional callback when "Hide editor" is chosen (docked presentation only) */
  onCollapse?: () => void;
  /** Whether the editor is in full-screen mode */
  isFullscreen?: boolean;
  /** Toggle full-screen mode */
  onToggleFullscreen?: () => void;
  /**
   * How the editor presents itself for the active layout. `reading` is the
   * generous centered column used when the editor is the primary region
   * (Relaxed write/split); `docked` is the compact sidebar used elsewhere.
   */
  presentation?: 'reading' | 'docked';
}

/** Where the writing was in an editor that another one takes over from. */
interface LeftOff {
  editor: Editor;
  pageId: string;
  /** Which load of the pages it was of ({@link useRichTextPagesStore}). */
  loads: number;
  content: JSONContent;
  from: number;
  to: number;
  hadFocus: boolean;
}

export function DocumentEditorPanel({
  onCollapse,
  isFullscreen,
  onToggleFullscreen,
  presentation = 'docked',
}: DocumentEditorPanelProps) {
  const { mobileActive } = useMobileAdaptation();
  const readingWidth = useUIPreferencesStore((s) => s.layout.readingWidth);
  const proseMargins = useUIPreferencesStore((s) => s.layout.proseMargins ?? 'normal');
  // Reserve the on-screen keyboard's height as panel padding so the mobile
  // bottom toolbar (last flex child) rides above the keyboard (JP-332).
  const keyboardInset = useKeyboardInset();
  const { activePageId, updatePageContent } = useRichTextPagesStore();
  // Reactive content for the read-only ProsePreview, so it reflects edits/sync
  // while shown — instead of an imperative `getState()` read in render.
  const activePageContent = useRichTextPagesStore((s) =>
    activePageId ? s.pages[activePageId]?.content : undefined,
  );

  // Prose editor selection. A **relay** document edits prose through the
  // offline-first `CollaborativeProseEditor` bound to the page's Y.XmlFragment
  // (the single source of truth); a **local-only** doc keeps the legacy
  // `TiptapEditor` (it has no Y.Doc / engine by design — JP-64). The panel still
  // owns the toolbar + autosave + persistence for both.
  const collabActive = useCollaborationStore((s) => s.isActive);
  const collabSynced = useCollaborationStore((s) => s.isSynced);
  // The offline-first engine (JP-108) exposes the Y.Doc once IndexedDB loads.
  // The collab editor mounts on engine-ready (`isIdbSynced`), NOT `isSynced`, so
  // prose typed offline / pre-sync goes straight into the persisted fragment and
  // merges on reconnect — no second (local) editor to diverge and clobber.
  const collabIdbSynced = useCollaborationStore((s) => s.isIdbSynced);
  // Bumped per session restart (switchDocument) — keys the editor so it rebinds
  // to the fresh Y.Doc instead of a destroyed one (the PR #60 lesson).
  const collabSessionEpoch = useCollaborationStore((s) => s.sessionEpoch);
  const collabDocId = useCollaborationStore((s) => s.config?.documentId ?? null);
  const getYjsDocument = useCollaborationStore((s) => s.getYjsDocument);
  const getSyncProvider = useCollaborationStore((s) => s.getSyncProvider);
  const localUser = usePresenceStore((s) => s.localUser);
  const currentDocId = usePersistenceStore((s) => s.currentDocumentId);

  // Relay-backed doc → collab editor; local-only → legacy editor. An active
  // session on this doc also counts (covers the window before the registry
  // catches up on a cold offline boot).
  const docRecordType = useDocumentRegistry((s) =>
    currentDocId ? s.getRecord(currentDocId)?.type : undefined,
  );
  const isRelayDoc =
    (!!currentDocId && currentDocId === collabDocId && collabActive) ||
    (docRecordType !== undefined && docRecordType !== 'local');

  // The engine (Y.Doc + y-indexeddb) is live for THIS exact doc.
  const engineReady =
    collabActive && collabIdbSynced && !!currentDocId && currentDocId === collabDocId;
  const collabYdoc = engineReady ? getYjsDocument()?.getDoc() ?? null : null;
  // Awareness + identity for live prose carets (CollaborationCursor). Shares the
  // awareness channel with canvas presence; null until the provider connects.
  const collabAwareness = engineReady ? getSyncProvider()?.getAwareness() ?? null : null;
  const collabUser = localUser ? { name: localUser.name, color: localUser.color } : null;
  const proseField = activePageId ? `prose:${activePageId}` : null;
  // Whether the fragment is the *established truth*. Use `getXmlFragment` (not
  // `share.get`) so it reflects content reliably even before the editor has
  // accessed the fragment — `share.get` returns undefined until first access and
  // would deadlock read-only. Create-if-absent (idempotent, no re-render). A
  // fragment seeded in a prior session persists via y-indexeddb, so a reopened
  // doc with prose reads non-empty here even offline.
  const fragHasContent =
    !!collabYdoc && !!proseField && collabYdoc.getXmlFragment(proseField).length > 0;
  // A page created offline in this shared doc, awaiting relay handoff (JP-335).
  // Its `prose:<id>` fragment is empty and never-synced, but editing it is safe:
  // the page id is fresh, so the fragment exists nowhere else — no competing
  // lineage to merge-double with (and the body-withhold keeps the relay's JSON
  // seeder from ever minting one).
  const activePagePending = usePendingSyncPages((s) =>
    activePageId ? activePageId in s.pending : false,
  );
  // The same for every page of a new document that the workspace is only now making,
  // once what's here of it is in the fragment.
  const isAdopted = useCollaborationStore((s) => s.isAdopted);
  const beingMade = useBeingMade(currentDocId) && isAdopted;
  // Editable when the engine is live AND the fragment is established. NOT gated on
  // the live connection — prose stays editable offline (offline-first). The relay
  // is the sole seeder (JP-284), so `collabSynced` adds the first-online-open case
  // (relay confirmed its state → adopt + edit an empty fragment). A never-synced
  // empty fragment stays read-only (ProsePreview) — there's nothing to adopt yet —
  // UNLESS it's a pending-sync page created offline (JP-335, above).
  const proseEditable =
    engineReady && (fragHasContent || collabSynced || activePagePending || beingMade);
  // Mount the live collab editor whenever the engine + fragment are ready. We do
  // NOT pre-screen the fragment's schema validity: y-prosemirror builds the doc
  // the same way the editor does, so any "fits-to-schema" build a screen could do
  // is exactly what the editor does anyway, while a strict `Node.check()` screen
  // false-positived valid-but-imperfect pages into read-only. The malformed-node
  // class is prevented upstream at the relay write gate (JP-328); a render crash
  // that slips through is caught by `ProseErrorBoundary`, which degrades to the
  // read-only HTML projection (never blank). Guarantee without the false-positive.
  const useCollabEditor = isRelayDoc && proseEditable && !!collabYdoc && !!proseField;

  const lastActivePageRef = useRef<string | null>(null);
  // Which load of the pages store lastActivePageRef belongs to. Page ids
  // survive copies and restores (a "vcs testing (Restored …)" copy keeps
  // rt-page-1), so a doc switch can land on an UNCHANGED activePageId — the
  // page-switch effect must detect the document boundary itself, not infer it
  // from the page id (JP-428). Nor from the document's id: a new document's
  // first save gives it one, and reloading then lost what had just been typed,
  // the caret and the undo history.
  const proseLoads = useRichTextPagesStore((s) => s.loads);
  const shownLoadRef = useRef<number | null>(null);
  /** The local editor whose pages those are. A workspace document has another for each page. */
  const loadedEditorRef = useRef<Editor | null>(null);
  // The prose page id the currently-mounted `editor` is bound to (null when the
  // active page is read-only `ProsePreview`, which mounts no editor). Lets the
  // page-switch save below verify the editor actually belongs to the page being
  // left, instead of cross-writing a read-only page's slot (JP-334).
  const editorPageIdRef = useRef<string | null>(null);
  /** The editor as mounted now, ahead of the `editor` state a render behind it. */
  const mountedEditorRef = useRef<Editor | null>(null);
  const isLoadingRef = useRef(false);
  /** Set while we're programmatically setting scrollTop (so the scroll listener
   *  doesn't persist transient values to the wrong page key). */
  const restoreInProgressRef = useRef(false);
  const pendingLoadRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);

  // A new document that the workspace didn't take goes on as a personal one, with
  // the local editor. That starts with the same text, down to a space at its end,
  // which the page's HTML would lose, and the caret where it was.
  const leftOffRef = useRef<LeftOff | null>(null);
  useEffect(
    () =>
      onGoingOnAs((docId) => {
        // It can have been left by now. What the editor shows is another document's then.
        if (docId !== usePersistenceStore.getState().currentDocumentId) return;
        // One that was personal before keeps its editor, and what's written in it next would be older here.
        if (!isRelayDocRef.current) return;
        const shared = mountedEditorRef.current;
        const pageId = editorPageIdRef.current;
        if (!shared || shared.isDestroyed || !pageId) return;
        const { from, to } = shared.state.selection;
        const { loads } = useRichTextPagesStore.getState();
        leftOffRef.current = { editor: shared, pageId, loads, content: shared.getJSON(), from, to, hadFocus: shared.view.hasFocus() };
      }),
    [],
  );

  // What acts on the writing from outside it (the palette's format commands,
  // DSK-255; a diagram from the canvas) loses this editor as it closes. The
  // page-switch effect below sets it, once it holds the page.
  useEffect(() => () => setActiveProseEditor(null), [editor]);

  // Paper Mode (DSK-48): the prose as the PDF's pages, in the reading column.
  const paperMode = usePaperModeActive() && presentation === 'reading';
  const { options: paperOptions, diagramsLeftOut } = usePaperOptions();
  usePaperLayout(editor, paperMode, paperOptions);
  // Popovers that portal to the body read this, to stay legible over the sheet.
  useEffect(() => {
    if (!paperMode) return;
    document.documentElement.setAttribute('data-paper-mode', '');
    return () => document.documentElement.removeAttribute('data-paper-mode');
  }, [paperMode]);
  const paperStyle = useMemo<Record<string, string> | undefined>(
    () =>
      paperMode
        ? {
            ...paperCssVariables(paperOptions),
            // The fonts the PDF embeds, so lines wrap where the PDF's do.
            '--paper-font': pdfFontFor(paperOptions.fontFamily).css,
            '--paper-mono': CODE_FONT.css,
          }
        : undefined,
    [paperMode, paperOptions],
  );
  // Name a new document from its first heading, or prompt once (DSK-209).
  useDocumentNaming(editor);
  useProseStats(editor);
  const editorRef = useRef<Editor | null>(null);

  // The actual scroll container is `.tiptap-editor` (overflow-y: auto). Tiptap's
  // EditorContent inserts its own wrapper between that div and `view.dom`, so
  // `view.dom.parentElement` is one level too shallow. Walk up until we find the
  // first ancestor whose computed style actually scrolls — that's the element
  // owning the live scrollTop.
  const getScrollEl = useCallback((ed: Editor | null = editorRef.current): HTMLElement | null => {
    const dom = ed?.view.dom as HTMLElement | undefined;
    if (!dom) return null;
    let node: HTMLElement | null = dom.parentElement;
    while (node) {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') return node;
      node = node.parentElement;
    }
    return null;
  }, []);

  // Keep ref in sync for use in effects/callbacks that shouldn't re-trigger
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  // Initialize pages on mount
  useEffect(() => {
    initializeRichTextPages();
  }, []);

  // Undo/redo is a per-page-session operation: every page load empties the
  // undo stack, so undo can neither revert the load (blanking the page) nor
  // walk back into a previous page's content (DSK-201, resetEditorHistory).

  /** Put a page into the local editor: as it's stored, or as another editor left off. */
  const loadPage = useCallback(
    (ed: Editor, pageId: string, leftOff?: LeftOff) => {
      // Read the freshest page content from the store, not from a stale closure
      const freshPage = useRichTextPagesStore.getState().pages[pageId];
      ed.commands.setContent(leftOff?.content ?? freshPage?.content ?? '<p></p>');
      // Wipe Tiptap's undo stack so the page-load transaction we just
      // dispatched can never be undone — and so undo/redo on this page
      // cannot walk back into transactions from previously-loaded pages.
      // This is the actual fix for the "undo on page 3 starts applying
      // page 1's content" bug.
      resetEditorHistory(ed);
      if (leftOff) {
        ed.commands.setTextSelection(leftOff);
        if (leftOff.hadFocus) ed.view.focus();
      }
      // Keep richTextStore in sync so TiptapEditor's content-watcher
      // never sees a mismatch and overwrites the freshly-loaded page.
      useRichTextStore.getState().loadContent({
        content: ed.getJSON(),
        version: RICH_TEXT_VERSION,
      });
      // Resolve blob:// images NOW: `commands.setContent` emits NO `update`
      // event (Tiptap's emitUpdate defaults to false), so the on-update
      // resolver in useResolveBlobImages never fires for panel-driven loads —
      // without this, images in a freshly-loaded page render as raw blob://
      // srcs the browser refuses ("Not allowed to load local resource",
      // JP-428). Immediate pass + next-frame pass, mirroring the hook (the
      // second pass covers node views that re-render after the first).
      const editorDom = ed.view.dom;
      void resolveBlobImagesIn(editorDom);
      requestAnimationFrame(() => void resolveBlobImagesIn(editorDom));
      // Restore scroll position after layout settles (retries + aborts on
      // user scroll — see restoreScrollTop).
      const savedScroll = useSessionStore.getState().getEditorScroll(pageId) ?? 0;
      const restoreEl = getScrollEl(ed);
      const finishRestore = () => {
        restoreInProgressRef.current = false;
      };
      if (!restoreEl) {
        finishRestore();
      } else {
        restoreInProgressRef.current = true;
        restoreScrollTop(restoreEl, savedScroll, finishRestore);
      }
    },
    [getScrollEl],
  );

  // Handle editor ready callback from TiptapEditor
  const handleEditorReady = useCallback((ed: Editor | null, pageId: string | null) => {
    setEditor(ed);
    // Track which page this editor edits, so the page-switch save can't pair the
    // incoming editor with the (read-only) page being left (JP-334).
    editorPageIdRef.current = ed ? pageId : null;
    mountedEditorRef.current = ed;
    // Before the next key press, which would find no editor to go to: the
    // page-switch effect below comes a moment later, and finds the page loaded.
    const leftOff = leftOffRef.current;
    if (ed && leftOff && leftOff.editor !== ed) {
      leftOffRef.current = null;
      queueMicrotask(() => {
        if (ed.isDestroyed || leftOff.loads !== useRichTextPagesStore.getState().loads) return;
        if (pendingLoadRef.current !== null) clearTimeout(pendingLoadRef.current);
        pendingLoadRef.current = null;
        isLoadingRef.current = false;
        loadPage(ed, leftOff.pageId, leftOff);
        shownLoadRef.current = leftOff.loads;
        loadedEditorRef.current = ed;
        lastActivePageRef.current = leftOff.pageId;
        setActiveProseEditor(ed);
      });
    }
    // Also keep window global for PDFExportDialog (non-component context)
    if (ed) {
      (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor = ed;
    } else {
      delete (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor;
    }
  }, [loadPage]);

  // Handle page switching - save current content and load new page content
  useEffect(() => {
    if (!editor || !activePageId) return;

    // Document boundary: the pages store now belongs to the NEW doc, while the
    // editor still shows the previous doc's page. Two consequences (JP-428):
    // the leaving-page persist below must NOT run (it would write the old
    // doc's prose into the new doc's same-id page slot), and the active page
    // must load even when its id is unchanged — otherwise a copy that keeps
    // its source's page ids opens blank (or on whatever the editor last held).
    // And so must it in a local editor that has just taken a shared one's
    // place, as Save as does to a workspace document: it starts with whatever
    // the last local page left behind.
    if (shownLoadRef.current !== proseLoads || (!isRelayDoc && loadedEditorRef.current !== editor)) {
      shownLoadRef.current = proseLoads;
      loadedEditorRef.current = editor;
      lastActivePageRef.current = null;
    }

    // The editor the panel has now, which for a relay document can already be
    // the next page's while `editor` is still this render's.
    const markLoaded = () => {
      if (mountedEditorRef.current === editor) setActiveProseEditor(editor);
    };

    // Same page — nothing to load
    if (lastActivePageRef.current === activePageId) {
      if (pendingLoadRef.current === null) markLoaded();
      return;
    }
    setActiveProseEditor(null);

    // Cancel any in-flight load from a previous (now-superseded) switch
    if (pendingLoadRef.current !== null) {
      clearTimeout(pendingLoadRef.current);
      pendingLoadRef.current = null;
    }

    // Save the page we are leaving. A local document's one editor still holds
    // it: only the load below puts the next page in, though the editor has
    // already named the next page as its own. A workspace document has an editor
    // for each page, or none for a read-only one, so there the mounted editor
    // must be the one bound to the page being left, or the incoming page's
    // content would land in it (JP-334); each mirrors its own page, so skipping
    // loses nothing. (Skip too if mid-load.)
    if (
      lastActivePageRef.current &&
      !isLoadingRef.current &&
      (!isRelayDoc || shouldPersistLeavingPage(editorPageIdRef.current, lastActivePageRef.current))
    ) {
      const currentContent = editor.getHTML();
      updatePageContent(lastActivePageRef.current, currentContent);
      const el = getScrollEl(editor);
      if (el) {
        useSessionStore.getState().saveEditorScroll(lastActivePageRef.current, el.scrollTop);
      }
    }

    const targetPageId = activePageId;
    isLoadingRef.current = true;
    restoreInProgressRef.current = true;
    lastActivePageRef.current = targetPageId;

    // Relay doc: prose is owned by the collab editor / preview (keyed per page,
    // bound to the page's Y.XmlFragment), so Yjs — not the local `setContent` —
    // drives content. The leaving page is already persisted above; skip the
    // local content swap entirely (the local TiptapEditor isn't mounted).
    if (isRelayDoc) {
      isLoadingRef.current = false;
      restoreInProgressRef.current = false;
      markLoaded();
      return;
    }

    pendingLoadRef.current = setTimeout(() => {
      pendingLoadRef.current = null;

      if (editorRef.current) loadPage(editorRef.current, targetPageId);
      isLoadingRef.current = false;
      markLoaded();
    }, 0);
    // `pages` is intentionally excluded from deps — it is read imperatively
    // inside the timeout to avoid stale closures and spurious re-runs.
  }, [activePageId, updatePageContent, editor, isRelayDoc, proseLoads, loadPage]);

  // Relay docs: the collab editor is keyed per page (`docId:pageId:sessionEpoch`)
  // so a page-switch remounts it and scroll resets to 0. The page-switch effect
  // above owns content for relay docs and skips the local restore, so restore
  // here once the freshly-mounted editor reports ready (`editor` changes). The
  // leaving page's scrollTop was already saved by the page-switch effect.
  useEffect(() => {
    if (!isRelayDoc || !editor) return;
    const pageId = lastActivePageRef.current;
    if (!pageId) return;
    const saved = useSessionStore.getState().getEditorScroll(pageId) ?? 0;
    if (saved <= 0) return;
    const el = getScrollEl(editor);
    if (!el) return;
    restoreInProgressRef.current = true;
    restoreScrollTop(el, saved, () => {
      restoreInProgressRef.current = false;
    });
  }, [editor, isRelayDoc, getScrollEl]);

  // Continuously persist scroll position of the active page (debounced).
  // Re-attaches whenever the editor instance changes since the scroll container
  // is owned by Tiptap (`editor.view.dom.parentElement`). We resolve the scroll
  // element from the live `editor` argument, not the ref, so the listener
  // attaches reliably on the very first frame the editor is ready.
  useEffect(() => {
    const el = getScrollEl(editor);
    if (!el) return;
    let frame: number | null = null;
    const onScroll = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        // Skip writes during page-load/restore so transient scroll events from
        // DOM rebuilds don't get persisted under the new page's key.
        if (isLoadingRef.current || restoreInProgressRef.current) return;
        // CROSS-PAGE GUARD: use lastActivePageRef (the page whose content is
        // actually mounted in the editor right now), not the store's
        // activePageId — the store flips synchronously when the user clicks a
        // tab, but editor content is only swapped after the page-load effect
        // runs. Reading the store here would persist the old page's scroll
        // (or content, in the autosave/unmount handlers below) into the new
        // page's slot.
        const pageId = lastActivePageRef.current;
        if (pageId) {
          useSessionStore.getState().saveEditorScroll(pageId, el.scrollTop);
        }
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [editor, getScrollEl]);

  // Copy the mounted editor's content into the pages store, the copy a save
  // serializes and a reload reads back (DSK-199). Writes to the page the editor
  // is showing (not the store's activePageId — see the cross-page guard in the
  // scroll handler above), and only when that is the open document's page:
  // until the load effect runs, the editor still holds the previous document,
  // whose page ids the new one may share.
  const isRelayDocRef = useRef(isRelayDoc);
  useEffect(() => {
    isRelayDocRef.current = isRelayDoc;
  }, [isRelayDoc]);
  const flushMountedPage = useCallback(() => {
    const ed = editorRef.current;
    const pageId = lastActivePageRef.current;
    if (!ed || ed.isDestroyed || !pageId) return;
    const flush = shouldFlushMountedPage({
      editorPageId: editorPageIdRef.current,
      shownPageId: pageId,
      shownLoad: shownLoadRef.current,
      storeLoad: useRichTextPagesStore.getState().loads,
      loading: isLoadingRef.current,
      editable: ed.isEditable,
      relay: isRelayDocRef.current,
    });
    if (flush) updatePageContent(pageId, ed.getHTML());
  }, [updatePageContent]);

  // Every save captures the editor first (DSK-199). Before this, a save took
  // the pages store as it stood, so text typed since the last copy below missed
  // every save, the unload and app-switch flushes included.
  useEffect(() => registerPreSaveFlush(flushMountedPage), [flushMountedPage]);

  // Keep the pages store current for its other readers (outline, offline
  // cache, export) between saves.
  useEffect(() => {
    const saveInterval = setInterval(flushMountedPage, 5000);
    return () => clearInterval(saveInterval);
  }, [flushMountedPage]);

  // Save on unmount
  useEffect(() => {
    return () => {
      // Cancel any pending page load before unmounting
      if (pendingLoadRef.current !== null) {
        clearTimeout(pendingLoadRef.current);
        pendingLoadRef.current = null;
      }
      // Same cross-page guard — write to whichever page is actually mounted.
      // Skip if a page-load is in flight (lastActivePageRef has already been
      // flipped to the target page but its content hasn't been swapped into
      // the editor yet — saving here would write the old page's content
      // into the new page's slot).
      // And never into another document's page with the same id (DSK-230).
      const pageId = lastActivePageRef.current;
      const sameDocument = shownLoadRef.current === useRichTextPagesStore.getState().loads;
      if (editorRef.current && pageId && !isLoadingRef.current && sameDocument) {
        const content = editorRef.current.getHTML();
        updatePageContent(pageId, content);
        const el = getScrollEl(editorRef.current);
        if (el) {
          useSessionStore.getState().saveEditorScroll(pageId, el.scrollTop);
        }
      }
    };
  }, [updatePageContent, getScrollEl]);

  // Exit full-screen on Escape
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen && onToggleFullscreen) {
        // An open list (a code block's language, say) closes itself, and full
        // screen stays (DSK-93). So does a file, which fills the screen here:
        // it would dock beside the writing if that left first.
        if (isEscapeForMenuAbove(e, null) || document.querySelector('.file-viewer-overlay')) return;
        onToggleFullscreen();
      }
    },
    [isFullscreen, onToggleFullscreen]
  );

  useEffect(() => {
    if (!isFullscreen) return;
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen, handleKeyDown]);

  // "Hide editor" only makes sense in the docked sidebar presentation; in the
  // primary reading column the focus switch governs prose vs canvas instead.
  const canHideEditor = !!onCollapse && !isFullscreen && presentation === 'docked';
  // A slim header where the panel is a sidebar (Designer, Technician, Power)
  // and in full screen (DSK-263). In Relaxed, full screen ends the page strip,
  // so the reading column keeps its height.
  const header =
    isFullscreen || canHideEditor ? (
      <DocumentPanelHeader
        isFullscreen={!!isFullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onHide={canHideEditor ? onCollapse : undefined}
      />
    ) : null;

  return (
    <TiptapEditorProvider value={editor}>
      <div
        className={`document-editor-panel ${isFullscreen ? 'fullscreen' : ''} ${
          presentation === 'reading' ? 'reading' : ''
        }${paperMode ? ' paper-mode' : ''}`}
        // Scoped to this subtree rather than stamped on <html>: the measure only
        // affects the reading column, so it needs no global side effect and stays
        // trivially testable.
        data-reading-width={readingWidth}
        data-prose-margins={proseMargins}
        // F6 moves focus between the top bar, the text and the canvas (DSK-214).
        data-focus-region="prose"
        style={
          mobileActive && keyboardInset > 0
            ? { paddingBottom: keyboardInset }
            : (paperStyle as CSSProperties | undefined)
        }
      >
        {header}
        {/* Desktop ribbon sits at the top; on mobile it's replaced by the
            bottom MobileProseToolbar rendered after the content (JP-332). */}
        {!mobileActive && <DocumentEditorToolbar />}
        {!mobileActive && <ProseSelectionBubble />}
        {/* In every layout: a phone has no ribbon, and "/" still needs its pickers. */}
        <SlashUiHost />
        <div className="document-editor-panel-content">
          {paperMode && diagramsLeftOut && (
            <p className="paper-mode-note" role="note">
              Diagrams aren't shown in Paper Mode. The PDF adds them, so its page numbers differ.
            </p>
          )}
          {/* Never blank (JP-328): a prose render crash degrades to the page's
              read-only HTML projection, not an empty panel; auto-resets on
              doc/page switch. */}
          <ProseErrorBoundary
            resetKeys={[currentDocId, activePageId]}
            fallbackHtml={activePageContent ?? '<p></p>'}
          >
            {!isRelayDoc ? (
              // Local-only doc: the legacy editor (no Y.Doc). It edits the active
              // page; pass that id so the leaving-page save guard pairs correctly.
              <TiptapEditor onEditorReady={(ed) => handleEditorReady(ed, activePageId)} />
            ) : useCollabEditor ? (
              <CollaborativeProseEditor
                key={`${currentDocId}:${activePageId}:${collabSessionEpoch}`}
                ydoc={collabYdoc!}
                field={proseField!}
                pageId={activePageId!}
                awareness={collabAwareness}
                user={collabUser}
                onEditorReady={handleEditorReady}
              />
            ) : (
              // Relay doc that isn't live-editable: engine still coming up
              // (sub-second), a never-synced doc opened offline, OR a fragment
              // that failed the schema pre-check (malformed — would crash the
              // live editor). Show the prose read-only rather than blank.
              <ProsePreview html={activePageContent || '<p></p>'} />
            )}
          </ProseErrorBoundary>
        </div>
        {/* Mobile: bottom formatting bar that squeezes the writing area above and
            rides above the on-screen keyboard (JP-332). */}
        {mobileActive && <MobileProseToolbar />}
      </div>
    </TiptapEditorProvider>
  );
}

interface DocumentPanelHeaderProps {
  isFullscreen: boolean;
  onToggleFullscreen: (() => void) | undefined;
  /** Hide editor, where the panel is a sidebar. */
  onHide: (() => void) | undefined;
}

/**
 * The document panel's slim header (DSK-263): which page it shows, full
 * screen, and Hide editor, which the tab row above the text used to hold.
 * Its own component so that reading page headings (which follows a shared
 * document's updates) re-renders the header, not the whole editor panel.
 */
function DocumentPanelHeader({ isFullscreen, onToggleFullscreen, onHide }: DocumentPanelHeaderProps) {
  const dock = useActivePanelState('document').dock;
  const headings = useProsePageHeadings();
  const activePageId = useRichTextPagesStore((s) => s.activePageId);
  const pageName = useRichTextPagesStore((s) => (s.activePageId ? s.pages[s.activePageId]?.name : undefined));
  return (
    <div className="document-editor-panel-header">
      <span className="document-editor-panel-header-title">
        {activePageId ? pageLabel('prose', pageName ?? '', headings[activePageId]) : ''}
      </span>
      {onToggleFullscreen && (
        <button
          type="button"
          className="document-editor-panel-collapse"
          onClick={onToggleFullscreen}
          title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
          aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
          aria-pressed={isFullscreen}
        >
          <Icon icon={isFullscreen ? Minimize2 : Maximize2} aria-hidden="true" />
        </button>
      )}
      {onHide && (
        <button type="button" className="document-editor-panel-collapse" onClick={onHide} title="Hide editor" aria-label="Hide editor">
          <Icon icon={dock === 'right' ? PanelRightClose : PanelLeftClose} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
