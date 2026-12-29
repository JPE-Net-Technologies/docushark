/**
 * UnifiedToolbar - The global app bar.
 *
 * App-level chrome only: document name + save status, the Relaxed focus switch,
 * the layout selector, whiteboard, help, and settings. Canvas-editing controls
 * (drawing tools, shape pickers, import, rebuild, undo/redo, canvas page tabs)
 * live in CanvasToolbar inside the canvas region so they don't leak app-wide.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { applyLayoutMode, commandShortcut } from '../engine/CommandRegistry';
import { DropdownMenu, MENU_SEPARATOR, menuAction, type DropdownMenuEntry } from './components/DropdownMenu';
import { LAYOUT_LABELS } from './layout/modes';
import { LAYOUT_MODES } from './layout/types';
import {
  CircleHelp,
  Settings,
  FolderOpen,
  Wrench,
  Pencil,
} from 'lucide-react';
import { Icon } from './icons';
import { useMobileAdaptation } from './layout/useMobileAdaptation';
import { MobileDocumentInfo } from './mobile/MobileDocumentInfo';
import { MobileSheet } from './mobile/MobileSheet';
import { ToolbarGroup } from './ToolbarGroup';
import { PDFExportDialog } from './PDFExportDialog';
import { VersionHistoryPanel } from './VersionHistoryPanel';
import { usePersistenceStore, UNTITLED_DOCUMENT_NAME } from '../store/persistenceStore';
import { openRestoredDocument } from '../services/openDocument';
import { useDocumentNamingStore } from '../services/documentNaming';
import { useRelaySessionUsable } from '../store/connectionStore';
import {
  activeDocReadOnlyReason,
  readOnlyExplanation,
  readOnlyNotice,
  useActiveDocReadOnly,
  useActiveDocReadOnlyReason,
  useActiveDocumentId,
  useActiveDocumentRecord,
} from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { useAutoSave } from '../hooks/useAutoSave';
import { opener } from '../platform/opener';
import { LayoutSelector } from './layout/LayoutSelector';
import { RelaxedFocusControl } from './layout/RelaxedFocusControl';
import { PaperModeToggle } from './layout/PaperModeToggle';
import { PhoneShareMenu, ShareMenu } from './share/ShareMenu';
import { useActiveLayoutMode } from './layout/useLayout';
import { isGuestSession } from '../guest/guestSession';
import { refreshIfNothingConnected, useIntegrationHubStore } from '../store/integrationHubStore';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { Popover } from './components/Popover';
import { ToolsPanel } from './tools/ToolsPanel';
import './UnifiedToolbar.css';

/**
 * Inline document name with save status. A document that can't be edited here
 * (the read-only gate) shows its name, and offers no rename.
 */
export function DocumentInfo() {
  const currentDocumentName = usePersistenceStore((state) => state.currentDocumentName);
  const renameDocument = usePersistenceStore((state) => state.renameDocument);
  const readOnlyReason = useActiveDocReadOnlyReason();

  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // An unnamed document says so, and naming it starts from a suggestion taken
  // from its content (DSK-209).
  const untitled = currentDocumentName === UNTITLED_DOCUMENT_NAME;
  const suggestion = useDocumentNamingStore((s) => s.suggestion);
  const titleEditRequest = useDocumentNamingStore((s) => s.titleEditRequest);

  const prefillRef = useRef('');
  const handleStartEdit = useCallback(() => {
    // The naming prompt asks here too: nothing to name on a read-only document.
    if (readOnlyReason !== null) return;
    const prefill = untitled && suggestion ? suggestion : currentDocumentName;
    prefillRef.current = prefill;
    setEditValue(prefill);
    setIsEditing(true);
  }, [currentDocumentName, untitled, suggestion, readOnlyReason]);

  // The "Give this document a name?" prompt's Rename opens the title here.
  const seenTitleEditRequest = useRef(titleEditRequest);
  useEffect(() => {
    if (titleEditRequest === seenTitleEditRequest.current) return;
    seenTitleEditRequest.current = titleEditRequest;
    handleStartEdit();
  }, [titleEditRequest, handleStartEdit]);

  const handleSubmit = useCallback(() => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== currentDocumentName) {
      // The field can be open when the document turns read-only: the rename is
      // refused then, and says why rather than putting the old name back.
      const reason = activeDocReadOnlyReason();
      if (reason !== null) {
        useNotificationStore.getState().info(`${readOnlyNotice(reason)}, so it can’t be renamed.`);
      } else {
        renameDocument(trimmed);
      }
    }
    setIsEditing(false);
  }, [editValue, currentDocumentName, renameDocument]);

  const handleCancel = useCallback(() => {
    setIsEditing(false);
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') handleSubmit();
      else if (e.key === 'Escape') handleCancel();
    },
    [handleSubmit, handleCancel]
  );

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  return (
    <div className="document-info">
      {isEditing ? (
        <input
          ref={inputRef}
          type="text"
          className="document-name-input"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          // Leaving the field renames only if the text was edited, so opening an
          // untitled document's title (pre-filled with a suggestion) and
          // clicking away doesn't name it; Enter accepts the suggestion.
          onBlur={() => (editValue.trim() !== prefillRef.current.trim() ? handleSubmit() : handleCancel())}
          onKeyDown={handleKeyDown}
        />
      ) : readOnlyReason !== null ? (
        <span className="document-name-button is-readonly" title={readOnlyExplanation(readOnlyReason)}>
          {currentDocumentName}
        </span>
      ) : (
        <button
          className={`document-name-button${untitled ? ' is-untitled' : ''}`}
          onClick={handleStartEdit}
          title={untitled ? 'Name this document' : 'Click to rename'}
        >
          {currentDocumentName}
          {untitled && <Icon icon={Pencil} size={12} aria-hidden="true" />}
        </button>
      )}
      <SaveStatusButton />
    </div>
  );
}

/**
 * The save status beside the document's name. A button, so the keyboard
 * reaches it too (DSK-203); it saves at once, as Mod+S does. It alone listens
 * to the save, so a save's status changes re-render it and not the name
 * editor beside it (DSK-32).
 */
function SaveStatusButton() {
  const { isDirty, status, saveNow } = useAutoSave();
  // "All changes saved" contradicts that the workspace has lost the content.
  if (useActiveDocReadOnlyReason() === 'content-lost') return null;
  const saveKeys = commandShortcut('file.save') ?? '';
  const saveStatusLabel =
    status === 'saving'
      ? 'Saving…'
      : isDirty
        ? `Unsaved changes. Save now (${saveKeys})`
        : `All changes saved. Save now (${saveKeys})`;
  return (
    <button
      type="button"
      className={`document-status ${status === 'saving' ? 'saving' : isDirty ? 'dirty' : 'saved'}`}
      onClick={saveNow}
      aria-label={saveStatusLabel}
      title={saveStatusLabel}
    >
      {status === 'saving' ? <SavingIcon /> : isDirty ? <DirtyIcon /> : <SavedIcon />}
    </button>
  );
}

function SavingIcon() {
  return (
    <svg className="status-icon saving-spin" width="14" height="14" viewBox="0 0 14 14" fill="none">
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="20 8" />
    </svg>
  );
}

function DirtyIcon() {
  return (
    <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
      <circle cx="7" cy="7" r="4" />
    </svg>
  );
}

function SavedIcon() {
  return (
    <svg className="status-icon saved-check" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path className="check-path" d="M3 7l3 3 5-6" />
    </svg>
  );
}

/**
 * Props for UnifiedToolbar.
 */
interface UnifiedToolbarProps {
  onOpenSettings?: () => void;
  onOpenLayoutSettings?: () => void;
  /** Open the first-class Documents surface (JP-218). */
  onOpenDocuments?: () => void;
}

/**
 * Open documentation in the system browser. `platform.opener` uses the
 * bundled/offline docs on desktop and the online docs on web (and as a
 * desktop fallback).
 */
async function openDocsHandler() {
  await opener.openDocs();
}

/**
 * UnifiedToolbar component — the global app bar.
 */
export function UnifiedToolbar({
  onOpenSettings,
  onOpenLayoutSettings,
  onOpenDocuments,
}: UnifiedToolbarProps) {
  const activeLayout = useActiveLayoutMode();
  const [showPdfExport, setShowPdfExport] = useState(false);
  // Anchor rect doubles as the open flag — a popover with no anchor has nowhere
  // to be, so the two can never disagree.
  const [toolsAnchor, setToolsAnchor] = useState<DOMRect | null>(null);
  const toolsOpen = toolsAnchor !== null;
  const toolsBtnRef = useRef<HTMLButtonElement>(null);
  // The document version history is open for (DSK-272): the panel belongs to
  // it, and closes if another document opens, unless a restore is under way
  // (a restore retires the document, then opens its copy).
  const [historyDocId, setHistoryDocId] = useState<string | null>(null);
  // Its name as it was when opened: a restore retires the document midway.
  const [historyDocName, setHistoryDocName] = useState('');
  const restoringRef = useRef(false);
  // JP-370: import writes into the active doc → disable it on a view-only doc.
  // Whiteboard (scratch overlay), Export, Help and Settings stay read-safe.
  // Re-render subscription only; the guard itself is the command's canExecute.
  void useActiveDocReadOnly();
  /**
   * JP-464: a guest reading a published link is not an app user. Affordances
   * that assume a library, a session, or ownership (Documents, the document
   * identity/rename cluster, Import, Whiteboard, Version history, Settings)
   * are hidden — they would lead a stranger into an empty or irrelevant
   * surface. What stays is what serves *reading*: the layout/focus controls,
   * PDF export, and help.
   */
  const guest = isGuestSession();
  // JP-185: version history is a cloud-doc, REST-backed affordance — show it
  // only for the active relay doc while the cached session token is usable.
  const activeDocId = useActiveDocumentId();
  // The open document, for the version-history opener (an event listener).
  const activeDocIdRef = useRef(activeDocId);
  activeDocIdRef.current = activeDocId;
  // Another document opened: version history was for the last one (DSK-272).
  useEffect(() => {
    if (historyDocId && activeDocId !== historyDocId && !restoringRef.current) setHistoryDocId(null);
  }, [activeDocId, historyDocId]);
  const activeDocRecord = useActiveDocumentRecord();
  const relaySessionUsable = useRelaySessionUsable();
  const documentName = usePersistenceStore((state) => state.currentDocumentName);
  const documentNameRef = useRef(documentName);
  documentNameRef.current = documentName;
  // Subscriptions kept purely to drive re-render: the Tools panel reads each
  // command's `canExecute` at render time, so this component must re-render
  // when the state behind those guards moves. The availability RULE itself now
  // lives once, beside the command in CommandRegistry.
  void activeDocRecord;
  void relaySessionUsable;
  // Same reason, for the integration actions contributed into the registry:
  // they are derived from the hub, so the grid has to re-render when it loads.
  // The subscription lives here rather than in ToolsPanel, which stays generic
  // — it renders commands and does not know integrations exist.
  void useIntegrationHubStore((s) => s.hub);

  // The prose tab bar prefetches the hub, but it is not always mounted — a
  // Diagram-focused layout has no prose tabs at all, and Tools would then offer
  // no integration actions however long you waited. The store coalesces and
  // caches with a TTL, so asking again here costs nothing.
  useEffect(() => {
    void useIntegrationHubStore.getState().ensureLoaded();
  }, []);

  // With nothing connected, opening Tools asks again past the cache (DSK-194):
  // a connection just made on the account site would otherwise stay missing.
  useEffect(() => {
    if (toolsOpen) refreshIfNothingConnected(activeWorkspaceId());
  }, [toolsOpen]);

  // Restoring from inside the open doc. As a new document (older relays): the
  // relay tombstones the source id and the Deleted broadcast carries OUR user
  // id, so the self-initiated guard deliberately does nothing locally —
  // navigate to the restored copy explicitly (the handleOpen pattern), or fall
  // back to the Documents surface so the user is never left sitting in the dead
  // doc. In place (DSK-43): the panel calls this, with the same id, only when
  // this session isn't live and must reload the document to see the change.
  const handleRestored = useCallback(
    (docId: string, how: { inPlace: boolean }) => openRestoredDocument(docId, how, onOpenDocuments),
    [onOpenDocuments],
  );
  // On mobile the bar goes icon-only and Tools opens as a sheet, which also holds
  // the documentation: there is no room for a Help button (DSK-222).
  const { mobileActive } = useMobileAdaptation();

  // The PDF export dialog lives in this component's local state, so the palette
  // (and any other caller) opens it via an event — mirroring the import bridge.
  // Both dialogs live in this component's local state, so any caller opens them
  // by event. That indirection is what lets the command be defined once, beside
  // every other command, instead of the toolbar owning a private copy that only
  // its own menu could reach — which is how version history ended up absent
  // from the palette entirely.
  useEffect(() => {
    const openPdf = () => setShowPdfExport(true);
    const openHistory = () => {
      setHistoryDocName(documentNameRef.current);
      setHistoryDocId(activeDocIdRef.current);
    };
    window.addEventListener('docushark:open-pdf-export', openPdf);
    window.addEventListener('docushark:open-version-history', openHistory);
    return () => {
      window.removeEventListener('docushark:open-pdf-export', openPdf);
      window.removeEventListener('docushark:open-version-history', openHistory);
    };
  }, []);

  // Settings and, on a phone, Layout… (DSK-276): the catalogue's commands open
  // what the bar's own controls do, so a phone reaches them from Tools.
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  useEffect(() => {
    const openSettings = () => onOpenSettings?.();
    const openLayoutMenu = () => setLayoutMenuOpen(true);
    window.addEventListener('docushark:open-settings', openSettings);
    window.addEventListener('docushark:open-layout-menu', openLayoutMenu);
    return () => {
      window.removeEventListener('docushark:open-settings', openSettings);
      window.removeEventListener('docushark:open-layout-menu', openLayoutMenu);
    };
  }, [onOpenSettings]);
  const layoutEntries: DropdownMenuEntry[] = [
    ...LAYOUT_MODES.map((mode) =>
      menuAction({
        id: `layout-${mode}`,
        label: LAYOUT_LABELS[mode],
        checked: activeLayout === mode,
        onSelect: () => applyLayoutMode(mode),
      }),
    ),
    ...(onOpenLayoutSettings
      ? [MENU_SEPARATOR, menuAction({ id: 'layout-customize', label: 'Customize layout…', onSelect: onOpenLayoutSettings })]
      : []),
  ];

  // The Tools catalogue used to be built here, and the command palette built a
  // second one in CommandRegistry. They described the same actions and had
  // drifted — import carried two labels, the PDF dialog had two paths in, and
  // version history existed only here so the palette could not reach it.
  //
  // The registry is now the only catalogue; `ToolsPanel` renders it. The store
  // subscriptions above are still needed: a command's `canExecute` is read at
  // render time, so this component must re-render when the state behind those
  // guards changes, even though it no longer reads the values itself.



  return (
    <>
    <div className="unified-toolbar" data-focus-region="topbar">
      {/* Left: Documents launcher + document identity */}
      <div className="unified-toolbar-left">
        {onOpenDocuments && !guest && (
          <button
            className="toolbar-documents-btn"
            onClick={onOpenDocuments}
            title={`Documents (${commandShortcut('view.documents') ?? ''})`}
            aria-label="Documents"
          >
            <Icon icon={FolderOpen} size={14} />
            <span className="toolbar-label">Documents</span>
          </button>
        )}
        {/* JP-464: a guest already has the document's identity (name +
            published date) in the guest bar above, and `DocumentInfo` carries
            rename + sync affordances that mean nothing to a reader. */}
        {guest ? null : mobileActive ? <MobileDocumentInfo /> : <DocumentInfo />}
      </div>

      {/* Right: view controls (the context cluster) + app actions */}
      <div className="unified-toolbar-right">
        <ToolbarGroup label="View" className="unified-toolbar-view">
          {activeLayout === 'relaxed' && <RelaxedFocusControl />}
          <PaperModeToggle />
          {/* A phone's bar has no room for the chip: Tools → Layout… opens the
              same choice as a sheet (DSK-276). */}
          {!mobileActive && <LayoutSelector onOpenLayoutSettings={onOpenLayoutSettings} />}
        </ToolbarGroup>

        <ToolbarGroup label="Actions" className="unified-toolbar-actions">
          {/* DSK-257: share the open document from here. A phone gets the same
              items as an icon and a bottom sheet (DSK-276); a guest has nothing
              to share. */}
          {!guest && (mobileActive ? <PhoneShareMenu /> : <ShareMenu />)}
          {/* A panel, not a menu: `DropdownMenu` is a role="menu" with
              roving tabindex whose children must be menu items, so a tile
              grid inside it would break its keyboard model. Deliberately
              click-to-open too — the old menu opened on hover, which is
              fine for a four-row list and a hazard for a grid you scan. */}
          <button
            ref={toolsBtnRef}
            type="button"
            className="toolbar-menu-chip toolbar-tools-btn"
            title="Tools"
            aria-label="Tools"
            aria-haspopup="dialog"
            aria-expanded={toolsOpen}
            onClick={() =>
              setToolsAnchor(
                toolsOpen ? null : (toolsBtnRef.current?.getBoundingClientRect() ?? null),
              )
            }
          >
            <Icon icon={Wrench} size={14} />
            <span className="toolbar-label">Tools</span>
            <span className="toolbar-tools-chevron" aria-hidden="true">▾</span>
          </button>
          {toolsAnchor &&
            (mobileActive ? (
              <MobileSheet placement="bottom" title="Tools" onClose={() => setToolsAnchor(null)}>
                <ToolsPanel
                  phone
                  onAction={() => setToolsAnchor(null)}
                  onOpenPalette={() =>
                    window.dispatchEvent(new CustomEvent('docushark:toggle-command-palette'))
                  }
                />
              </MobileSheet>
            ) : (
              <Popover
                anchor={toolsAnchor}
                align="right"
                label="Tools"
                triggerRef={toolsBtnRef}
                onClose={() => setToolsAnchor(null)}
              >
                <ToolsPanel
                  onAction={() => setToolsAnchor(null)}
                  onOpenPalette={() =>
                    window.dispatchEvent(new CustomEvent('docushark:toggle-command-palette'))
                  }
                />
              </Popover>
            ))}
          {/* Tools → Layout… on a phone (DSK-276): the layout chip's choice, as a
              sheet, since the bar has no room for the chip. */}
          {mobileActive && layoutMenuOpen && (
            <DropdownMenu
              open
              onOpenChange={setLayoutMenuOpen}
              anchorPoint={{ x: 0, y: 0 }}
              sheetTitle="Layout"
              entries={layoutEntries}
            />
          )}
          {!mobileActive && (
            <button
              className="toolbar-help-btn"
              onClick={() => void openDocsHandler()}
              title="Open documentation (F1)"
              aria-label="Open documentation"
            >
              <Icon icon={CircleHelp} />
            </button>
          )}
          {/* On a phone, Settings is in Tools (DSK-276). */}
          {onOpenSettings && !guest && !mobileActive && (
            <button
              className="toolbar-settings-btn"
              onClick={onOpenSettings}
              title="Settings (Documents, Theme, Storage, Libraries)"
            >
              <Icon icon={Settings} size={14} />
              <span className="toolbar-label">Settings</span>
            </button>
          )}
        </ToolbarGroup>
      </div>
    </div>
    <PDFExportDialog isOpen={showPdfExport} onClose={() => setShowPdfExport(false)} />
    {historyDocId && (
      <VersionHistoryPanel
        docId={historyDocId}
        docName={historyDocName}
        onClose={() => {
          restoringRef.current = false;
          setHistoryDocId(null);
        }}
        onRestoreStart={() => {
          restoringRef.current = true;
        }}
        onRestoreEnd={() => {
          restoringRef.current = false;
        }}
        onRestored={handleRestored}
      />
    )}
    </>
  );
}

export default UnifiedToolbar;
