import { useEffect, useMemo, useRef, useState, useCallback, lazy, Suspense } from 'react';
import './App.css';
import './mobile/mobile.css';
import { CanvasContainer } from './CanvasContainer';
import { DockedFileViewer } from './DockedFileViewer';
import { FileViewerHost } from './FileViewerHost';
import { useFileView } from './useFileView';
import { PropertyPanel } from './PropertyPanel';
import { LayerPanel } from './LayerPanel';
import { NavigatorPanel } from './NavigatorPanel';
import { useActivePanelState, useActiveLayoutMode, useLayoutActions } from './layout/useLayout';
import { noteSurface } from './layout/useActiveSurface';
import {
  isCanvasHidden,
  propertiesDockedVisible,
  paneBand,
  rendersDocked,
  resolveRegions,
} from './layout/modes';
import { useBreakpoint } from './layout/useBreakpoint';
import { useMobileAdaptation } from './layout/useMobileAdaptation';
import { COMPACT_WIDTH_QUERY, useMediaQuery } from './layout/useMediaQuery';
import { MobilePreviewGate } from './mobile/MobilePreviewGate';
import { MobileSelection } from './mobile/MobileSelection';
import { MobilePageBar } from './mobile/MobilePageBar';
import { usePageBar } from './mobile/usePageBar';
import { PageStrip } from './pages/PageStrip';
import { PagesOverlay } from './pages/PagesOverlay';
import { pagesPlacement } from './pages/pagesPlacement';
import { MirrorDialogsHost } from './integrations/MirrorDialogsHost';
import { Files, Layers, Maximize2 } from 'lucide-react';
import { Icon } from './icons';
import { FlyoutPanel, type FlyoutRailButton } from './layout/FlyoutPanel';
import { layersPlacement } from './layout/layersPlacement';
import { SharedPanelTabs, usePropertiesRequestShowsTab } from './layout/SidePanelTabs';
import { usePropertiesOnSelection } from './selectionBar/usePropertiesOnSelection';
import { PanelChromeWrapper } from './layout/PanelChromeWrapper';
import { DockedPanel } from './layout/DockedPanel';
import { DocumentToggleRail } from './layout/DocumentToggleRail';
import { RelaxedSplitHandle } from './layout/RelaxedSplitHandle';
import { dispatchKey } from '../engine/CommandRegistry';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useSessionStore } from '../store/sessionStore';
import { isMacOS } from '../utils/platform';
import { TitleBar } from './chrome/TitleBar';
import { SettingsModal } from './SettingsModal';
import { DocumentsHome } from './home/DocumentsHome';
import { UnifiedToolbar } from './UnifiedToolbar';
import { CanvasToolbar } from './CanvasToolbar';
import { StatusBar } from './StatusBar';
import { FloatingCollabIndicator } from './FloatingCollabIndicator';
import { NotificationToast } from './NotificationToast';
import { ConfirmDialogHost } from './confirm/ConfirmDialog';
import { CloudSignInHost } from './cloud/CloudSignInHost';
import { AccessPanelHost } from './access/AccessPanel';
import { openCloudSignIn } from './cloud/cloudSignInStore';
import { BlobSyncToastBridge } from './BlobSyncToastBridge';
import { ErrorBoundary } from './ErrorBoundary';
import { DocumentEditorLoading } from './DocumentEditorLoading';
import { ConnectionStatusBanner } from './ConnectionStatusBanner';
import { LostContentBanner } from './LostContentBanner';
import { registerNetworkStatusWatcher } from '../services/networkStatusWatcher';
import { registerConnectionWakeWatcher } from '../services/connectionWakeWatcher';
import { CommandPalette } from './CommandPalette';
import { ShortcutsOverlay } from './shortcuts/ShortcutsOverlay';
import { LayoutTransition } from './layout/LayoutTransition';
import { HintToast } from './hints/HintToast';
import { useHintTriggers } from './hints/useHintTriggers';
import { useWindowToggle } from './useWindowToggle';
import { ShapeSearchPanel } from './ShapeSearchPanel';
import { Whiteboard } from './Whiteboard';
import { usePageStore } from '../store/pageStore';
import { useHistoryStore } from '../store/historyStore';
import {
  initializePersistence,
  usePersistenceStore,
  isRelayDocId,
  getLastOpenedDocId,
} from '../store/persistenceStore';
import { restoreCloudSession, notifyCloudSessionExpired } from '../api/restoreCloudSession';
import { ensureSignInResumed } from '../api/resumeInterruptedSignIn';
import { initConnectionNotifications } from '../store/connectionStore';
import { registerTokenRefresher } from '../api/tokenRefresh';
import { createCloudTokenRefresher } from '../api/cloudTokenRefresher';
import { useRelayDocumentStore, isCloudSignedIn, handleReplayFailure, saveStamp } from '../store/relayDocumentStore';
import { rebuildConnectorRoutes } from '../engine/selectionLayout';
import { registerRelayListAutoRefresh } from '../services/relayListAutoRefresh';
import { useTrashStore } from '../store/trashStore';
import { ensureDocBlobsLocal } from '../store/offlineAvailability';
import { keepQueuedWorkApart } from '../services/queuedSaves';
import { useUserStore } from '../store/userStore';
import { useConnectionStore } from '../store/connectionStore';
import { windowControls } from '../platform/window';
import {
  initTransferService,
  getTransferService,
} from '../services/DocumentTransferService';
import {
  loadDocumentFromStorage,
  saveDocumentToStorage,
} from '../store/persistenceStore';
import { getDocumentMetadata } from '../types/Document';
import { useAutoSaveInstall } from '../hooks/useAutoSave';
import { useCollaborationSync } from '../collaboration';
import { isCollabContentDoc } from '../collaboration/collaborationStore';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import type { ImportContext } from '../services/FileImportService';
import { isGuestSession } from '../guest/guestSession';
import { TooltipLayer } from './TooltipLayer';

/**
 * The docked writing panel can grow as wide as Relaxed's wide reading column
 * (64rem plus its margins), not only to the 600px other panels stop at (DSK-90).
 */
const DOCUMENT_PANEL_MAX = 1100;

// Lazy-load the rich-text editor panel so the tiptap stack (+ katex via
// LatexExtension, + nspell via SpellcheckService) is split out of the main
// bundle and only fetched when a document panel is actually shown.
const DocumentEditorPanel = lazy(() =>
  import('./DocumentEditorPanel').then((m) => ({ default: m.DocumentEditorPanel })),
);

// Initialize connection notifications (runs once at module load)
initConnectionNotifications();

// JP-420: register the concrete silent-refresh strategy for the JP-100 seam.
// Safe unconditionally — it no-ops without a cloud connection and memoizes a
// cloud that doesn't expose the renewal endpoint yet.
registerTokenRefresher(createCloudTokenRefresher());

/** The onboarding hints' triggers (DSK-22), mounted only while the editor shows. */
function HintTriggers(): null {
  useHintTriggers();
  return null;
}

function App({ authCallbackConsumed = false }: { authCallbackConsumed?: boolean } = {}) {
  const initializeDefault = usePageStore((state) => state.initializeDefault);
  const persistenceInitializedRef = useRef(false);

  // Settings modal state
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'general' | 'appearance'>('general');

  // Top-level app surface. The Documents "home" (JP-218) is a first-class
  // peer to the editor — full-bleed, reachable any time, and left by opening a
  // document. Not a modal: the editor stays mounted underneath so its state
  // survives the round trip.
  const [appView, setAppView] = useState<'editor' | 'documents'>('editor');

  // Command palette state (Cmd/Ctrl+K)
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);

  // Shape search state (Ctrl+F)
  const [isSearchOpen, setIsSearchOpen] = useState(false);

  // Get rebuild function from document store

  // Custom chrome opt-in — drives both the in-app TitleBar render and the
  // Tauri native-decoration toggle synced below. Gated to the desktop shell:
  // `windowControls.isSupported()` is false on the PWA, so a persisted (or
  // legacy, pre-JP-107) `true` never renders a controls-less in-app TitleBar
  // on web. Force-disabled on macOS too: the traffic-light controls and
  // unified titlebar are too tightly coupled to native decorations for the
  // cross-platform in-app TitleBar to be a credible swap.
  const customChromePref = useUIPreferencesStore((s) => s.layout.customChrome);
  const customChrome = customChromePref && windowControls.isSupported() && !isMacOS();

  // Layout-driven panel visibility. The store is the source of truth; switching
  // layouts (Step 4) or moving panels (Step 6) flows through here.
  const activeMode = useActiveLayoutMode();
  const documentPanelState = useActivePanelState('document');
  const propertiesPanelState = useActivePanelState('properties');
  const layersPanelState = useActivePanelState('layers');
  const navigatorPanelState = useActivePanelState('navigator');
  const layoutActions = useLayoutActions();
  const isDocumentVisible = documentPanelState.visible;
  // Relaxed never docks Properties (selection-only overlay) even if a stale
  // pinned/visible override persisted from before it was un-pinnable here —
  // otherwise it shows docked over the prose, including in `write` focus.
  const isPropertiesVisible = propertiesDockedVisible(activeMode, propertiesPanelState);
  const isNavigatorVisible = navigatorPanelState.visible;
  const navigatorUsesFlyout =
    isNavigatorVisible && !rendersDocked(activeMode, navigatorPanelState);
  // Properties panel uses the fly-out wrapper in Designer/Technician unless the
  // user has pinned it for this layout. Power keeps it docked; Relaxed hides
  // it (unless selection triggers the transient overlay — see below).
  const propertiesUsesFlyout =
    isPropertiesVisible && !rendersDocked(activeMode, propertiesPanelState);

  // Relaxed writing-first layout: the prose editor is the primary region and
  // `relaxedFocus` (plus the viewport band) decides how the canvas appears.
  // Other layouts ignore this and use the docked panel machinery below.
  const relaxedFocus = useSessionStore((s) => s.relaxedFocus);

  // Relaxed gets a railless, selection-triggered Properties overlay. The
  // selection size subscription drives mounting; FlyoutPanel's own
  // expandOnSelection then handles the slide-in/out within the mounted node.
  // Suppressed in `write` focus — the canvas is hidden there, so a lingering
  // selection must not pop the Properties overlay over the prose.
  const selectionCount = useSessionStore((s) => s.selectedIds.size);
  const { followsSelection: propertiesFollowSelection, onDismiss: onDismissProperties } = usePropertiesOnSelection();
  const relaxedTransientProps =
    activeMode === 'relaxed' &&
    relaxedFocus !== 'write' &&
    !isPropertiesVisible &&
    selectionCount > 0 &&
    propertiesFollowSelection;
  const renderProperties = isPropertiesVisible || relaxedTransientProps;

  // A short window lays its panes out as a narrow one does (DSK-261).
  const band = paneBand(useBreakpoint());
  // Experimental mobile chrome (JP-332): inert until the user opts in on a small
  // touch screen. Slices hang their mobile overrides off `data-mobile` + this flag.
  const { mobileActive } = useMobileAdaptation();

  // Where Layers shows (DSK-26): a tab beside Properties on the same side, its
  // own side panel otherwise, and the floating panel in Relaxed and on a phone.
  const layersAt = layersPlacement({
    mode: activeMode,
    properties: propertiesPanelState,
    layers: layersPanelState,
    mobileActive,
  });
  const layersTab = layersAt === 'tab';
  const layersUsesFlyout = layersAt === 'panel' && !rendersDocked(activeMode, layersPanelState);
  const sidePanelTab = useUIPreferencesStore((s) => s.sidePanelTab);
  const setSidePanelTab = useUIPreferencesStore((s) => s.setSidePanelTab);
  const sidePanelRequest = useSessionStore((s) => s.sidePanelRequest);
  usePropertiesRequestShowsTab(layersTab);
  // A flyout opening because of the selection shows the properties too: the
  // selection asked for them (DSK-225).
  const showPropertiesTab = useCallback(() => setSidePanelTab('properties'), [setSidePanelTab]);
  // One rail button per tab, so either is one click away.
  const sharedRail = useMemo<FlyoutRailButton[]>(
    () => [
      {
        id: 'properties',
        label: 'Properties',
        icon: <span style={{ fontSize: 12, fontWeight: 700 }}>P</span>,
        onActivate: () => setSidePanelTab('properties'),
      },
      { id: 'layers', label: 'Layers', icon: <Icon icon={Layers} size={14} />, onActivate: () => setSidePanelTab('layers') },
    ],
    [setSidePanelTab],
  );
  const sharedChrome = layersTab
    ? {
        members: ['properties', 'layers'] as const,
        active: sidePanelTab,
        activeLabel: sidePanelTab === 'layers' ? 'Layers' : 'Properties',
      }
    : undefined;
  const layersRequestSeq = sidePanelRequest?.tab === 'layers' ? sidePanelRequest.seq : undefined;
  // Layers on its own, beside the canvas (DSK-26): Properties is hidden or on
  // the other side. Framed as the Pages sidebar is, flying out in Designer and
  // Technician unless pinned.
  // Properties, docked on either side (DSK-51): a fly-out in Designer and
  // Technician unless pinned, and in Relaxed a railless overlay that follows
  // the selection; otherwise a plain docked panel. The left one carries a
  // class for its styles.
  const renderPropertiesPanel = (side: 'left' | 'right') => {
    const leftClass = side === 'left' ? { className: 'property-panel-left-dock' } : {};
    return (
      <PanelChromeWrapper panelId="properties" shared={sharedChrome}>
        <ErrorBoundary sectionName="Properties">
          {propertiesUsesFlyout || relaxedTransientProps ? (
            <FlyoutPanel
              panelId="properties"
              label={layersTab ? 'Properties and Layers' : 'Properties'}
              icon={<span style={{ fontSize: 12, fontWeight: 700 }}>P</span>}
              expandOnSelection={propertiesFollowSelection}
              onDismiss={onDismissProperties}
              side={side}
              showRail={!relaxedTransientProps}
              headerTitle={layersTab ? <SharedPanelTabs /> : undefined}
              railButtons={layersTab ? sharedRail : undefined}
              keepOpenWithoutSelection={layersTab && sidePanelTab === 'layers'}
              onAutoExpand={layersTab ? showPropertiesTab : undefined}
              openSignal={layersTab ? sidePanelRequest?.seq : undefined}
            >
              <PropertyPanel {...leftClass} layersTab={layersTab} tabRowInHeader />
            </FlyoutPanel>
          ) : (
            <PropertyPanel {...leftClass} layersTab={layersTab} />
          )}
        </ErrorBoundary>
      </PanelChromeWrapper>
    );
  };

  const renderOwnLayersPanel = (side: 'left' | 'right') => (
    <PanelChromeWrapper panelId="layers">
      <ErrorBoundary sectionName="Layers">
        {layersUsesFlyout ? (
          <FlyoutPanel
            panelId="layers"
            label="Layers"
            icon={<Icon icon={Layers} size={14} />}
            side={side}
            openSignal={layersRequestSeq}
          >
            <LayerPanel embedded />
          </FlyoutPanel>
        ) : (
          <DockedPanel panelId="layers" side={side} defaultWidth={280} minWidth={200}>
            <LayerPanel embedded heading />
          </DockedPanel>
        )}
      </ErrorBoundary>
    </PanelChromeWrapper>
  );
  const compactWidth = useMediaQuery(COMPACT_WIDTH_QUERY);
  const regions = resolveRegions(activeMode, relaxedFocus, band);
  // A phone (or a small window) in Relaxed: a page bar in place of the tab rows (DSK-261).
  const pageBar = usePageBar();
  const isRelaxed = activeMode === 'relaxed';
  // The canvas wrapper is rendered once for every layout (so the engine never
  // remounts on a layout switch). In Relaxed it becomes a resizable secondary
  // pane in split focus, or hides in write focus; elsewhere it stays dominant.
  // A docked file can take the canvas's place, or a pane of its own beside what's on screen.
  const fileView = useFileView();
  const dockedFile = fileView?.placement ? fileView : null;
  const canvasIsCovered = dockedFile?.placement === 'instead-of-canvas';
  const canvasIsSecondary = isRelaxed && regions.primary === 'document' && regions.split && !canvasIsCovered;
  // Shared with StatusBar, which drops its canvas-only readouts when the canvas
  // is hidden — the two must agree on what "no canvas" means.
  const canvasIsHidden = canvasIsCovered || isCanvasHidden(activeMode, relaxedFocus, band);
  const relaxedSplitCanvasWidth = useUIPreferencesStore((s) => s.relaxedSplitCanvasWidth);
  const canvasWrapperClass = [
    'canvas-area-wrapper',
    (canvasIsSecondary || dockedFile) && 'canvas-area-wrapper--secondary',
    canvasIsHidden && 'is-collapsed',
  ]
    .filter(Boolean)
    .join(' ');

  // The writing view's full screen: in the session store, since the top bar,
  // the document panel's header and the page commands reach it too (DSK-263).
  const isEditorFullscreen = useSessionStore((s) => s.editorFullscreen);

  // Where the pages show: the strip, or the Pages sidebar docked in its place
  // or over the page (DSK-263).
  const pagesOverlayOpen = useSessionStore((s) => s.pagesOverlayOpen);
  const placement = pagesPlacement({
    editorView: appView === 'editor',
    pageBar,
    fullscreen: isEditorFullscreen,
    sidebarOn: isNavigatorVisible,
    band,
    mobileActive,
    overlayOpen: pagesOverlayOpen,
  });
  // The sidebar over the page goes once the window can dock it, or the page
  // bar takes over, so it doesn't come back by surprise later.
  useEffect(() => {
    if (pagesOverlayOpen && !placement.sidebarOver) useSessionStore.getState().setPagesOverlayOpen(false);
  }, [pagesOverlayOpen, placement.sidebarOver]);

  // Import context from canvas engine
  const getImportContextRef = useRef<(() => ImportContext | null) | null>(null);

  const handleEngineReady = useCallback((getter: () => ImportContext | null) => {
    getImportContextRef.current = getter;
  }, []);

  const getImportContext = useCallback((): ImportContext | null => {
    return getImportContextRef.current?.() ?? null;
  }, []);

  // Autosave, installed without listening to it: the status is read where
  // it's shown, so a save doesn't re-render App and everything under it
  // (DSK-32).
  useAutoSaveInstall();

  // Sync the native window decorations to the customChrome preference. Hiding
  // decorations switches to our in-app TitleBar; restoring them swaps back to
  // the OS frame. Runs at mount and on every preference change. No-op on web
  // (platform.window reports unsupported).
  useEffect(() => {
    windowControls
      .setDecorations(!customChrome)
      .then(() => {
        if (windowControls.isSupported()) {
          console.log(`[App] window decorations set to ${!customChrome} (customChrome=${customChrome})`);
        }
      })
      .catch((err) => {
        // Loud error so a missing capability doesn't fail silently again.
        console.error('[App] Failed to sync window decorations:', err);
      });
  }, [customChrome]);

  // Collaboration sync hook - enables bidirectional CRDT sync
  useCollaborationSync();

  // Open settings callback
  const handleOpenSettings = useCallback(() => {
    setSettingsInitialTab('general');
    setIsSettingsOpen(true);
  }, []);

  // Documents surface (JP-218) entry / exit.
  const handleOpenDocuments = useCallback(() => setAppView('documents'), []);
  const handleLeaveToEditor = useCallback(() => setAppView('editor'), []);

  const handleOpenLayoutSettings = useCallback(() => {
    setSettingsInitialTab('appearance');
    setIsSettingsOpen(true);
  }, []);

  const handleCloseSettings = useCallback(() => {
    setIsSettingsOpen(false);
  }, []);

  // Rebuild all connector routes: its own history step, like every command.
  const handleRebuildConnectors = useCallback(() => rebuildConnectorRoutes(), []);

  // Collapse handler for document editor panel — writes through to the layout
  // store so the change is scoped to the active layout's overrides and
  // persists per-doc.
  const handleCollapseEditor = useCallback(() => {
    layoutActions.setPanelVisible('document', false);
  }, [layoutActions]);

  // Full-screen toggle for document editor
  const handleToggleFullscreen = useCallback(() => {
    const session = useSessionStore.getState();
    session.setEditorFullscreen(!session.editorFullscreen);
  }, []);

  // Global keyboard shortcuts — the single window-level owner. Every global
  // binding (palette, search, documents, layout 1-4, relaxed focus, F1) lives in
  // the central registry; this just routes the event through it (the registry
  // owns preventDefault + the per-binding while-typing rule). React-state actions
  // (palette/search toggle, documents) are bridged back via CustomEvents below.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      dispatchKey(e, 'global');
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Bridge registry commands that need App's React state, rendering at once so
  // a key typed straight after the shortcut lands in the opened field.
  useWindowToggle('docushark:toggle-command-palette', setIsPaletteOpen);
  useWindowToggle('docushark:toggle-search', setIsSearchOpen);

  // The command palette can't reach React state directly; "Go to Documents"
  // dispatches an event (mirrors the import-diagram command). Listen for it.
  useEffect(() => {
    const open = () => setAppView('documents');
    window.addEventListener('docushark:open-documents', open);
    return () => window.removeEventListener('docushark:open-documents', open);
  }, []);

  // Open the Cloud sign-in modal, e.g. from the connection banner's "Reconnect"
  // (JP-237) or an expired-session notice. The modal portals over any view, so
  // there's no view switch — just pop the store open.
  useEffect(() => {
    const open = () => openCloudSignIn();
    window.addEventListener('docushark:open-cloud-connect', open);
    return () => window.removeEventListener('docushark:open-cloud-connect', open);
  }, []);

  // Drive the relay connection off the browser's online/offline events (JP-237)
  // so losing/regaining network reflects immediately instead of waiting on the
  // WebSocket's slow TCP timeout.
  useEffect(() => registerNetworkStatusWatcher(), []);

  // Wake-from-background recovery (JP-420): on tab-visible/refocus, refresh a
  // near-expiry token, revive a stalled reconnect, or probe a zombie socket —
  // the backgrounded-PWA cases the online/offline events never report.
  useEffect(() => registerConnectionWakeWatcher(), []);

  // Refresh the relay document list on regained focus / connectivity (JP-324
  // #10) so a doc transferred from another session appears without a manual
  // reload while sitting idle on a local/offline doc. Guarded + throttled in the
  // service; no-ops when signed out.
  useEffect(() => registerRelayListAutoRefresh(), []);

  // Initialize persistence on mount
  useEffect(() => {
    if (persistenceInitializedRef.current) return;
    persistenceInitializedRef.current = true;

    // JP-464: a guest (share-link) mount hydrated its document BEFORE this
    // component existed and must run NONE of the session boot — no cloud
    // restore, no last-document reopen (which would replace the guest doc),
    // no cache warmup, no migrations. The guest tab is render-only.
    if (isGuestSession()) return;

    // Warmup relay document cache from IndexedDB (async, non-blocking)
    useRelayDocumentStore.getState().warmupCache().catch(console.error);

    // Sweep expired trash + reclaim its blobs, then surface what remains in the
    // bin for the Documents Trash view (JP-291). Non-blocking.
    void useTrashStore.getState().expireSweep().then(() => useTrashStore.getState().refresh());

    // Ask the browser to make our storage persistent so it won't evict the
    // offline sync queue / relay cache under storage pressure (PWA durability;
    // no-op / unsupported outside the browser). Best-effort, non-blocking.
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      void navigator.storage
        .persisted()
        .then((already) => (already ? undefined : navigator.storage.persist()))
        .catch(() => {});
    }

    // Wire the offline sync queue: durably persisted relay-doc saves made
    // while offline get replayed to the relay on reconnect (JP-106). The
    // manager auto-processes its queue when the connection becomes
    // authenticated; we give it a provider that pushes via the relay store.
    // A save the workspace refuses (access revoked) moves to Trash instead of
    // failing forever (DSK-13, `handleReplayFailure`). One of a document the
    // workspace already has never replaces it (DSK-320, `keepQueuedWorkApart`).
    const syncManager = getSyncStateManager({ autoProcessOnReconnect: true });
    syncManager.setProvider({
      saveDocument: async (doc, expectedVersion) => {
        const sentAt = saveStamp();
        try {
          if (await keepQueuedWorkApart(doc)) return undefined;
          return await useRelayDocumentStore.getState().saveToHost(doc, expectedVersion);
        } catch (e) {
          await handleReplayFailure(doc.id, e, sentAt);
          throw e;
        }
      },
      deleteDocument: (id) => useRelayDocumentStore.getState().deleteFromHost(id),
      isReady: () =>
        useConnectionStore.getState().status === 'authenticated' &&
        useRelayDocumentStore.getState().authenticated,
      isLive: isCollabContentDoc,
    });
    syncManager.initialize().catch(console.error);

    // Initialize the two-phase document transfer service. Reads/writes
    // localStorage directly so it can roll back without touching the
    // editor's current-doc state.
    initTransferService({
      loadDocument: (id) => loadDocumentFromStorage(id),
      saveDocument: (doc) => {
        saveDocumentToStorage(doc);
        const metadata = getDocumentMetadata(doc);
        usePersistenceStore.setState((state) => ({
          documents: { ...state.documents, [doc.id]: metadata },
        }));
      },
      getCurrentUser: () => {
        const user = useUserStore.getState().currentUser;
        if (!user?.id) return null;
        return {
          id: user.id,
          displayName: user.displayName || user.username || 'Unknown',
        };
      },
      saveToHost: async (doc, opts) => {
        await useRelayDocumentStore.getState().saveToHost(doc, undefined, opts);
      },
      deleteFromHost: (id) => useRelayDocumentStore.getState().deleteFromHost(id),
      ensureBlobsAvailableLocally: (doc) => ensureDocBlobsLocal(doc),
      // Transfer runs over the REST `saveToHost`, so a usable cloud session
      // (REST-only cached OR live WS) is sufficient — gating on the live WS
      // status blocked the first transfer after a REST-only sign-in.
      isAuthenticated: () => isCloudSignedIn(),
      updateMetadata: (docId, metadata) => {
        usePersistenceStore.setState((state) => ({
          documents: { ...state.documents, [docId]: metadata },
        }));
      },
    });

    // Reconcile any transfer that was interrupted by a crash/reload.
    getTransferService()
      ?.recoverPendingTransfer()
      .catch((err) => console.error('[App] Transfer recovery failed:', err));

    // Rescue any pre-v2 team documents into the local document store
    // (Tauri-only, one-shot, gated by a localStorage flag).
    void (async () => {
      try {
        const { runTeamDocumentMigration } = await import(
          '../migrations/teamDocumentMigration'
        );
        await runTeamDocumentMigration();
      } catch (err) {
        console.error('[App] Team-doc migration failed:', err);
      }
    })();

    // Boot auto-sign-in (Lean): actually USE the saved relay token on restart.
    // Run BEFORE opening the last doc so the token is live in the connection
    // store first. For a relay-doc boot, JP-324 Slice 1 brings up the full WS
    // session (and loads the list) when the doc reopens, so we only assert the
    // token (proactiveList: false). For a local/no-doc boot we additionally load
    // the live cloud list over REST (race-free — no WS/engine). Skipped on the
    // web-OAuth callback load, which already signed in.
    void (async () => {
      if (!authCallbackConsumed) {
        try {
          const bootRelay = isRelayDocId(getLastOpenedDocId());
          const result = await restoreCloudSession({ proactiveList: !bootRelay });
          if (result.status === 'expired') notifyCloudSessionExpired();

          // JP-455: a sign-in interrupted by this restart (an evicted PWA, a
          // navigation) left a still-live grant. Pick the poll back up so the
          // authorize page's "it will finish signing in automatically" promise
          // holds. Deliberately silent and non-blocking — no modal is opened,
          // matching the existing rule that the user chooses when to re-pair;
          // if it succeeds they simply find themselves signed in.
          if (result.status !== 'restored') {
            void ensureSignInResumed().catch((err) => {
              console.error('[App] Resuming interrupted sign-in failed:', err);
            });
          }
        } catch (err) {
          console.error('[App] Boot cloud-session restore failed:', err);
        }
      }

      // Check if we have any saved documents
      const documents = usePersistenceStore.getState().documents;
      const hasDocuments = Object.keys(documents).length > 0;

      if (hasDocuments) {
        // Initialize from persistence (loads last document or creates new)
        initializePersistence();
      } else {
        // First time use: create default page (blank canvas)
        initializeDefault();

        // Set history active page
        const pageId = usePageStore.getState().activePageId;
        if (pageId) {
          useHistoryStore.getState().setActivePage(pageId);
        }
      }
    })();

  }, [initializeDefault, authCallbackConsumed]);

  return (
    <div
      className="app"
      data-mobile={mobileActive ? 'true' : undefined}
      data-selection={selectionCount > 0 ? 'true' : undefined}
    >
      <MobilePreviewGate />
      <ConnectionStatusBanner />
      <LostContentBanner />
        {/* Custom-chrome title bar stays in the document browser — it carries the
            desktop window controls. The editor app bar (document title, layouts,
            export…) is editor-only, so it's hidden while the browser is open
            (DocumentsHome has its own chrome + Back-to-editor). */}
        {customChrome && <TitleBar />}
        {appView === 'editor' && (
          <UnifiedToolbar
            onOpenSettings={handleOpenSettings}
            onOpenLayoutSettings={handleOpenLayoutSettings}
            onOpenDocuments={handleOpenDocuments}
          />
        )}
        {appView === 'editor' && pageBar && (
          <MobilePageBar
            trailing={
              regions.primary === 'document' ? (
                <button
                  type="button"
                  className="mobile-page-bar-step"
                  onClick={handleToggleFullscreen}
                  title="Full screen"
                  aria-label="Full screen"
                >
                  <Icon icon={Maximize2} size={18} />
                </button>
              ) : undefined
            }
          />
        )}
        {/* Every page in one row under the top bar, in all four layouts (DSK-263). */}
        {placement.strip && (
          <ErrorBoundary sectionName="Pages">
            <PageStrip />
          </ErrorBoundary>
        )}
        <main className="app-main" onPointerDownCapture={noteSurface} onFocusCapture={noteSurface}>
          {/* The Pages sidebar on the left (JP-475, DSK-263): outermost, where
              browsers and document apps keep their lists of pages. Docked =
              resizable (DockedPanel), so a deep subpage tree can be given the
              width it needs. */}
          {placement.sidebarDocked && navigatorPanelState.dock === 'left' && (
            <PanelChromeWrapper panelId="navigator">
              <ErrorBoundary sectionName="Pages">
                {navigatorUsesFlyout ? (
                  <FlyoutPanel panelId="navigator" label="Pages" icon={<Icon icon={Files} size={14} />} side="left">
                    <NavigatorPanel />
                  </FlyoutPanel>
                ) : (
                  <DockedPanel panelId="navigator" side="left" defaultWidth={300} minWidth={240}>
                    <NavigatorPanel docked />
                  </DockedPanel>
                )}
              </ErrorBoundary>
            </PanelChromeWrapper>
          )}

          {/* Document on left. In Relaxed the editor is the primary reading
              column (not a fixed sidebar); the focus switch in the toolbar
              decides whether the canvas shows alongside it. Hidden — not
              unmounted — in diagram focus so editor state survives switches. */}
          {isDocumentVisible && documentPanelState.dock === 'left' && (
            isRelaxed ? (
              <div
                className={`document-area-wrapper${
                  regions.primary === 'canvas' ? ' is-collapsed' : ''
                }${canvasIsSecondary || dockedFile ? ' document-area-wrapper--split' : ''}`}
              >
                <ErrorBoundary sectionName="Document Editor">
                  <Suspense fallback={<DocumentEditorLoading />}>
                    <DocumentEditorPanel
                      isFullscreen={isEditorFullscreen}
                      onToggleFullscreen={handleToggleFullscreen}
                      // Centered reading column whenever prose is the primary
                      // region — write AND split. Keyed on the region's role,
                      // not on `regions.split` (a pane-count boolean): the
                      // measure is now `min(100%, …)`, so in a split pane it
                      // simply resolves to the pane width and contributes
                      // gutters rather than a cap. Gating on the pane count
                      // instead left split prose flush against both edges.
                      presentation={regions.primary === 'document' ? 'reading' : 'docked'}
                    />
                  </Suspense>
                </ErrorBoundary>
              </div>
            ) : (
              <PanelChromeWrapper panelId="document">
                <DockedPanel panelId="document" side="left" defaultWidth={320} maxWidth={DOCUMENT_PANEL_MAX}>
                  <ErrorBoundary sectionName="Document Editor">
                    <Suspense fallback={<DocumentEditorLoading />}>
                      <DocumentEditorPanel
                        onCollapse={handleCollapseEditor}
                        isFullscreen={isEditorFullscreen}
                        onToggleFullscreen={handleToggleFullscreen}
                      />
                    </Suspense>
                  </ErrorBoundary>
                </DockedPanel>
              </PanelChromeWrapper>
            )
          )}

          {/* Properties on left (suppressed on mobile — MobilePropertySheet,
              through MobileSelection below, takes over). */}
          {!mobileActive && renderProperties && propertiesPanelState.dock === 'left' && renderPropertiesPanel('left')}

          {layersAt === 'panel' && layersPanelState.dock === 'left' && renderOwnLayersPanel('left')}

          {/* Canvas — always present (one mount across every layout). Sizing
              for the Relaxed secondary/hidden states comes from the class; in
              split focus the explicit width is user-draggable. */}
          {/* The Split divider, in its gutter on the canvas pane's left edge. */}
          {canvasIsSecondary && <RelaxedSplitHandle />}
          <div
            className={canvasWrapperClass}
            data-focus-region="canvas"
            // An explicit (dragged) width wins, as long as the row has the room;
            // when null the responsive `.canvas-area-wrapper--secondary` CSS
            // clamp owns the ~50/50 split.
            style={
              canvasIsSecondary && relaxedSplitCanvasWidth != null
                ? { flex: `0 1 ${relaxedSplitCanvasWidth}px` }
                : undefined
            }
          >
            <ErrorBoundary sectionName="Canvas Toolbar">
              <CanvasToolbar
                getImportContext={getImportContext}
                onRebuildConnectors={handleRebuildConnectors}
              />
            </ErrorBoundary>
            <CanvasContainer
              className="canvas-area"
              showGrid={true}
              showFps={import.meta.env.DEV}
              onEngineReady={handleEngineReady}
            />
            {!isDocumentVisible && (
              <DocumentToggleRail side={documentPanelState.dock} />
            )}
            {/* The floating Layers panel, in Relaxed and on a phone (DSK-26). */}
            {layersAt === 'overlay' && (
              <ErrorBoundary sectionName="Layers">
                <LayerPanel />
              </ErrorBoundary>
            )}
          </div>

          {/* The file someone is reading, docked. */}
          {dockedFile && (
            <ErrorBoundary sectionName="File">
              <DockedFileViewer file={dockedFile.file} fills={canvasIsCovered && !isRelaxed} />
            </ErrorBoundary>
          )}

          {layersAt === 'panel' && layersPanelState.dock === 'right' && renderOwnLayersPanel('right')}

          {/* Properties on right (suppressed on mobile — see sheet below). */}
          {!mobileActive && renderProperties && propertiesPanelState.dock === 'right' && renderPropertiesPanel('right')}

          {/* The Pages sidebar on the right, where someone has moved it. */}
          {placement.sidebarDocked && navigatorPanelState.dock === 'right' && (
            <PanelChromeWrapper panelId="navigator">
              <ErrorBoundary sectionName="Pages">
                {navigatorUsesFlyout ? (
                  <FlyoutPanel panelId="navigator" label="Pages" icon={<Icon icon={Files} size={14} />} side="right">
                    <NavigatorPanel />
                  </FlyoutPanel>
                ) : (
                  <DockedPanel panelId="navigator" side="right" defaultWidth={300} minWidth={240}>
                    <NavigatorPanel docked />
                  </DockedPanel>
                )}
              </ErrorBoundary>
            </PanelChromeWrapper>
          )}

          {/* Document on right */}
          {isDocumentVisible && documentPanelState.dock === 'right' && (
            <PanelChromeWrapper panelId="document">
              <DockedPanel panelId="document" side="right" defaultWidth={320} maxWidth={DOCUMENT_PANEL_MAX}>
                <ErrorBoundary sectionName="Document Editor">
                  <Suspense fallback={<DocumentEditorLoading />}>
                    <DocumentEditorPanel
                      onCollapse={handleCollapseEditor}
                      isFullscreen={isEditorFullscreen}
                      onToggleFullscreen={handleToggleFullscreen}
                    />
                  </Suspense>
                </ErrorBoundary>
              </DockedPanel>
            </PanelChromeWrapper>
          )}

          {/* The Pages sidebar over the page, on a window too narrow to dock it (DSK-263). */}
          {placement.sidebarOver && <PagesOverlay />}

          {/* Documents surface (JP-218) overlays the editor *content area* only,
              so the title bar + toolbar (and the window controls) stay above it
              and remain usable. The editor stays mounted underneath. */}
          {appView === 'documents' && (
            <DocumentsHome
              onLeaveToEditor={handleLeaveToEditor}
              onOpenSettings={handleOpenSettings}
            />
          )}
        </main>
        {/* The status bar is editor chrome, like the toolbar hidden above. On a
            phone (either way up) the Documents surface takes its height
            instead: under the surface's full-height drawer it read as the
            drawer being cut off, and its canvas readouts mean nothing there
            (DSK-196). Desktop keeps it. */}
        {!(appView === 'documents' && (compactWidth || mobileActive)) && <StatusBar />}

        {/* Floating, draggable collaboration indicator (JP-315). Hides itself
            when no remote collaborators are present. */}
        <FloatingCollabIndicator />

        {/* Settings Modal (includes Documents, Storage, etc.) */}
        <SettingsModal
          isOpen={isSettingsOpen}
          onClose={handleCloseSettings}
          initialTab={settingsInitialTab}
        />

        {/* Mobile: a selection brings a small bar, and properties a sheet when
            asked for (DSK-223), instead of a docked panel that would eat the
            small screen. */}
        {appView === 'editor' && <MobileSelection />}

        {/* Command Palette (Cmd/Ctrl+K) */}
        <CommandPalette isOpen={isPaletteOpen} onClose={() => setIsPaletteOpen(false)} />
        {/* Keyboard shortcuts (?), DSK-22 */}
        <ShortcutsOverlay />
        {/* Onboarding hints, in the editor (DSK-22) */}
        {appView === 'editor' && <HintTriggers />}
        {/* A layout switch eases its panels in (DSK-37). */}
        {appView === 'editor' && <LayoutTransition />}
        {appView === 'editor' && <HintToast />}
        {/* Tooltips for every control that carries tip() (DSK-217). */}
        <TooltipLayer />

        {/* Shape Search (Ctrl+F) */}
        <ShapeSearchPanel isOpen={isSearchOpen} onClose={() => setIsSearchOpen(false)} />

        {/* Whiteboard overlay (Ctrl+I). What a note holds comes with the document. */}
        <ErrorBoundary sectionName="Whiteboard">
          <Whiteboard />
        </ErrorBoundary>

      {/* Toast notifications (incl. the blob-sync progress bridge) */}
      <NotificationToast />
      <BlobSyncToastBridge />

      {/* Styled confirmation prompts (replaces window.confirm) */}
      <ConfirmDialogHost />

      {/* Cloud sign-in / workspace management modal (portaled over any view) */}
      <CloudSignInHost />
      <AccessPanelHost />

      {/* The mirrored pages' dialogs: the Notion picker and Add subpages (DSK-263). */}
      <MirrorDialogsHost />

      {/* File viewer — app-level, not inside the canvas: a collapsed canvas is
          `display: none`, and a prose chip is usually clicked with the canvas
          hidden (Relaxed → Write). */}
      <FileViewerHost />
    </div>
  );
}

export default App;
