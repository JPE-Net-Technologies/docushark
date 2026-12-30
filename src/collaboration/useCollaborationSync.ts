/**
 * Hook for bidirectional sync between collaboration CRDT and document store.
 *
 * This hook:
 * 1. Subscribes to remote changes from CRDT and applies them to documentStore
 * 2. Subscribes to local documentStore changes and syncs them to CRDT
 * 3. Handles initialization when joining a collaboration session
 *
 * Usage:
 * ```typescript
 * function App() {
 *   useCollaborationSync();
 *   // ... rest of app
 * }
 * ```
 */

import { useEffect, useRef, useState } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { useReferenceStore } from '../store/referenceStore';
import { useFieldStore } from '../store/fieldStore';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { applyRemoteDocumentName, applyRemoteDocumentTags, loadDocumentFromStorage } from '../store/persistenceStore';
import { isAutoSaveSuppressed } from '../store/autoSaveGuard';
import { getProvenance, runWithProvenance } from '../store/writeProvenance';
import { useConnectionStore } from '../store/connectionStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { clearNotLive, setNotLive, useNotLiveStore } from '../store/notLive';
import { beingMade, isBeingMade } from '../store/beingMade';
import { useDocumentRegistry } from '../store/documentRegistry';
import { usePendingSyncPages, pendingPagesForDoc } from '../store/pendingSyncPages';
import { isKnownToRelay, useCollaborationStore } from './collaborationStore';
import { EarlyEdits } from './earlyEdits';
import { isAllThere } from './finishMaking';
import { fill, isUntouched, onScreen, outlineHere, takeDetails, writeOver } from './handOver';
import { askAboutRefusal } from './refusedDocument';
import { wasEverSynced } from './wasEverSynced';
import { healOrphanedProseFragments, prosePageMetaChanged, synthesizeProsePageMeta } from './proseInvariant';
import { ensureProseSchema } from './proseSchema';
import { useRelayOutOfReach } from './useRelayOutOfReach';
import type { YjsDocument, CanvasPageMeta } from './YjsDocument';
import { isGroup } from '../shapes/Shape';

/**
 * Adopt the relay's authoritative prose page LIST into `richTextPagesStore`
 * (JP-339), but only when non-empty — an empty list means the relay carries no
 * prose page list (a never-had-prose doc), where the local default-page
 * bootstrap (`rt-page-1`) must stand rather than be wiped. Caller runs this
 * inside a `remote-apply` provenance window so the local→CRDT subscription
 * skips the echo.
 */
function adoptProsePageList(yjsDoc: YjsDocument): void {
  const list = yjsDoc.getProsePageList();
  if (list.pageOrder.length === 0) return;
  useRichTextPagesStore.getState().applyRemoteProsePageList(list);
}

/**
 * Adopt the relay's authoritative canvas page LIST into `pageStore` (JP-339),
 * but only when non-empty — an empty list means the relay carries no canvas page
 * list, where the local pages (loaded from the JSON snapshot) stand. Caller runs
 * this inside a `remote-apply` provenance window so the local→CRDT subscription
 * skips the echo.
 */
function adoptCanvasPageList(yjsDoc: YjsDocument): void {
  const list = yjsDoc.getCanvasPageList();
  if (list.pageOrder.length === 0) return;
  usePageStore.getState().applyRemoteCanvasPageList(list);
}

/**
 * Take over what a document has besides its shapes: its sources (JP-89), fields,
 * settings (DSK-246) and both lists of pages, with the pages, names and order
 * from before this device joined. Run it inside a `remote-apply` window.
 */
function adoptAllButShapes(yjsDoc: YjsDocument): void {
  useReferenceStore.getState().loadReferences(yjsDoc.getReferenceLibrary());
  useFieldStore.getState().loadFields(yjsDoc.getFieldLibrary());
  useDocumentSettingsStore.getState().loadRemote(yjsDoc.getSettings());
  adoptProsePageList(yjsDoc);
  adoptCanvasPageList(yjsDoc);
}

/** Take over its name and its tags (JP-388). Both only change what's shown here, and write nothing back. */
function adoptDetails(yjsDoc: YjsDocument, docId: string): void {
  const name = yjsDoc.getName(); // raw, no "Untitled" default
  if (name) applyRemoteDocumentName(docId, name);
  const tags = yjsDoc.getTags();
  if (tags !== undefined) applyRemoteDocumentTags(docId, tags);
}

/**
 * Heal the writing pages once the Y.Doc holds the complete (idb+relay) truth.
 *
 * JP-338: collapse any prose page that came back doubled — a stale y-indexeddb
 * lineage (a cached live write) meeting the relay's deterministic seed
 * concatenates `body+body`. The collapse is a CRDT delete, so it propagates to
 * the relay + peers and heals everyone. No-op on clean docs.
 *
 * JP-423 fragment↔page-list invariant: log any `prose:*` root with content but
 * no `prosePages` meta; repair the ones the local store corroborates
 * (adoptProsePageList just reconciled it). A local→remote CRDT write, so
 * OUTSIDE any remote-apply window — like the pending-page handoff.
 */
function healProse(yjsDoc: YjsDocument): void {
  for (const pageId of useRichTextPagesStore.getState().pageOrder) yjsDoc.healDoubledProse(pageId);
  const docId = useCollaborationStore.getState().config?.documentId;
  if (docId) healOrphanedProseFragments(yjsDoc, docId);
}

/**
 * Add the saved shapes of a page made offline that the Y.Doc doesn't have. It's
 * on this device alone, so they can't be ones that somebody deleted.
 */
function seedMissingShapes(yjsDoc: YjsDocument, pageId: string): void {
  const page = usePageStore.getState().pages[pageId];
  if (!page) return;
  const captured = new Set(yjsDoc.getShapesForPage(pageId).map((shape) => shape.id));
  yjsDoc.seedPageShapes(
    pageId,
    Object.values(page.shapes).filter((shape) => !captured.has(shape.id)),
    page.shapeOrder.filter((id) => !captured.has(id)),
  );
}

/**
 * Whether a Y.Doc without shapes is all there is (DSK-318): the relay has told
 * this device of the page, and the saved document has no shapes either, only
 * what was drawn since it opened. Drawing offline can then go into the Y.Doc.
 * A saved document with shapes is the newer of the two, and stays in view.
 */
function isKnownAndEmpty(yjsDoc: YjsDocument, pageId: string | null, early: EarlyEdits): boolean {
  if (!pageId || usePendingSyncPages.getState().pending[pageId]) return false;
  return early.coverEverything() && yjsDoc.getCanvasPageList().pages[pageId] !== undefined;
}

/**
 * Hook that manages bidirectional sync between CRDT and document store.
 *
 * Call this hook once at the app root level to enable collaboration sync.
 */
export function useCollaborationSync(): void {
  const isActive = useCollaborationStore((state) => state.isActive);
  const isSynced = useCollaborationStore((state) => state.isSynced);
  const isIdbSynced = useCollaborationStore((state) => state.isIdbSynced);
  const joinRefusal = useCollaborationStore((state) => state.joinRefusal);
  const joinRefusals = useCollaborationStore((state) => state.joinRefusals);
  // A WS provider is attached only when the session has a token (engine ≠
  // provider, JP-108 step 3). Offline / pre-sign-in there is no provider, so
  // `isSynced` never flips — the adopt must instead key off the local
  // `y-indexeddb` load alone (the Y.Doc IS the complete truth with no relay to
  // merge). `config.token` is the reactive proxy for "provider attached".
  const hasProvider = useCollaborationStore((state) => state.config?.token != null);
  const getYjsDocument = useCollaborationStore((state) => state.getYjsDocument);
  // Bumped per startSession (incl. switchDocument's restart) — drives the view
  // effects to re-bind to the new YjsDocument instance.
  const sessionEpoch = useCollaborationStore((state) => state.sessionEpoch);
  const syncShape = useCollaborationStore((state) => state.syncShape);
  const syncDeleteShape = useCollaborationStore((state) => state.syncDeleteShape);
  const syncShapeOrder = useCollaborationStore((state) => state.syncShapeOrder);
  const syncReference = useCollaborationStore((state) => state.syncReference);
  const syncDeleteReference = useCollaborationStore((state) => state.syncDeleteReference);
  const syncReferenceStyle = useCollaborationStore((state) => state.syncReferenceStyle);
  const syncField = useCollaborationStore((state) => state.syncField);
  const syncDeleteField = useCollaborationStore((state) => state.syncDeleteField);
  const syncDocumentSetting = useCollaborationStore((state) => state.syncDocumentSetting);
  const syncProsePage = useCollaborationStore((state) => state.syncProsePage);
  const syncDeleteProsePage = useCollaborationStore((state) => state.syncDeleteProsePage);
  const syncProsePageOrder = useCollaborationStore((state) => state.syncProsePageOrder);
  const syncCanvasPage = useCollaborationStore((state) => state.syncCanvasPage);
  const syncDeleteCanvasPage = useCollaborationStore((state) => state.syncDeleteCanvasPage);
  const syncCanvasPageOrder = useCollaborationStore((state) => state.syncCanvasPageOrder);

  // Track if we've initialized for this session
  const initializedRef = useRef(false);
  // Whether that was before the relay answered (DSK-318).
  const adoptedEarlyRef = useRef(false);
  // What's drawn until then (DSK-318).
  const earlyEditsRef = useRef(new EarlyEdits());
  const [schemaLoads, setSchemaLoads] = useState(0);
  const outOfReach = useRelayOutOfReach(isActive && hasProvider && isIdbSynced && !isSynced, sessionEpoch);

  // JP-340: the active canvas page drives which per-page shape surface the
  // YjsDocument binds + loads into the render surface. The rebind effect (below)
  // re-binds + loads on every change, so every page is live-editable and
  // live-rendering (no off-page guard needed — that was the JP-341 stopgap).
  const activePageId = usePageStore((state) => state.activePageId);
  // A page made offline keeps what's drawn on it until the relay has it, with
  // or without the adopt below, which can wait for the relay while it's open.
  const onOfflinePage = usePendingSyncPages(({ pending }) => activePageId !== null && activePageId in pending);

  // Subscribe to remote CRDT changes and apply to local store
  useEffect(() => {
    // Signing out of a document that isn't here yet leaves it open, without a
    // session: what was noted is still to go into it.
    const openDocId = isActive
      ? useCollaborationStore.getState().config?.documentId
      : useNotLiveStore.getState().documentId;
    earlyEditsRef.current.begin(openDocId ?? undefined);
    if (!isActive) {
      initializedRef.current = false;
      useCollaborationStore.getState()._setAdopted(false);
      return;
    }

    const yjsDoc = getYjsDocument();
    if (!yjsDoc) return;

    // This effect re-runs whenever `sessionEpoch` bumps — i.e. a NEW YjsDocument
    // instance (switchDocument restart). Reset `initializedRef` so the adopt
    // effect re-runs against the new instance; otherwise it stays `true` from
    // the previous session and the new doc is never adopted into the view.
    initializedRef.current = false;
    useCollaborationStore.getState()._setAdopted(false);

    // Handle remote shape changes
    const unsubShapes = yjsDoc.onShapeChange((added, updated, removed) => {
      runWithProvenance('remote-apply', () => {
        const store = useDocumentStore.getState();

        // Add new shapes
        if (added.length > 0) {
          store.addShapes(added);
        }

        // Update existing shapes: whole, not merged. A field this one has lost (an
        // undo, or a colleague clearing it) would otherwise stay here, and go back
        // into the document with the next edit (DSK-228).
        for (const shape of updated) {
          store.replaceShape(shape);
        }

        // Remove deleted shapes
        if (removed.length > 0) {
          store.deleteShapes(removed);
        }

        // What's at the top level may have changed. One transaction, an undo
        // above all, can deliver the order before these shapes, when it named
        // ones the store didn't have yet: read it again now they're here (DSK-221).
        if (added.length > 0 || removed.length > 0 || updated.some(isGroup)) {
          store.reorderShapes(yjsDoc.getShapeOrder());
        }
      });
    });

    // Handle remote order changes
    const unsubOrder = yjsDoc.onOrderChange((order) => {
      runWithProvenance('remote-apply', () => {
        useDocumentStore.getState().reorderShapes(order);
      });
    });

    // Until the views follow this Y.Doc, they show the saved copy, and that whole.
    // What's in the Y.Doc by then can be older: this device's sync data, loading.
    // The adopt below takes everything over that the rest of these handle.
    // Nor what the workspace has made of a new document's blank one, before
    // what's here has gone over it (`handOver.ts`).
    const onceFollowed = (apply: () => void) => () => {
      if (initializedRef.current && !isBeingMade(openDocId)) apply();
    };

    // Handle remote document-name changes (CRDT-native rename). The name lives
    // in the Y.Doc `metadata` map (`title`); apply it to local state without
    // writing back (applyRemoteDocumentName is local-only, so no loop).
    const unsubMeta = yjsDoc.onMetadataChange(onceFollowed(() => {
      const docId = useCollaborationStore.getState().config?.documentId;
      if (docId) adoptDetails(yjsDoc, docId);
    }));

    // Handle remote reference-library changes (JP-89). Coarse bulk reload from
    // the merged Y.Doc snapshot — `runWithProvenance('remote-apply')` so the
    // local referenceStore→Y.Doc subscription below skips it (no echo loop).
    const unsubRefs = yjsDoc.onReferenceChange(onceFollowed(() => {
      runWithProvenance('remote-apply', () => {
        useReferenceStore.getState().loadReferences(yjsDoc.getReferenceLibrary());
      });
    }));

    // Handle remote field-library changes (Phase 3b). Same coarse bulk-reload
    // pattern as references — `remote-apply` so the local fieldStore→Y.Doc
    // subscription below skips it (no echo loop).
    const unsubFields = yjsDoc.onFieldChange(onceFollowed(() => {
      runWithProvenance('remote-apply', () => {
        useFieldStore.getState().loadFields(yjsDoc.getFieldLibrary());
      });
    }));

    // Handle remote document-settings changes (DSK-246). Same coarse reload —
    // `remote-apply` so the local settings→Y.Doc subscription below skips it.
    const unsubSettings = yjsDoc.onSettingsChange(onceFollowed(() => {
      runWithProvenance('remote-apply', () => {
        useDocumentSettingsStore.getState().loadRemote(yjsDoc.getSettings());
      });
    }));

    // Handle remote prose page-LIST changes (JP-339). Coarse bulk-merge from the
    // merged Y.Doc snapshot — `remote-apply` so the local richTextPagesStore→Y.Doc
    // subscription below skips it (no echo loop). The merge preserves each page's
    // already-synced `content`, so an MCP-added tab appears live without reload
    // and without clobbering prose. Skipped when the list is empty: an empty map
    // is "the relay has no prose page list" (a never-had-prose doc), where the
    // local default-page bootstrap (`rt-page-1`) must stand, not be wiped.
    const unsubProsePages = yjsDoc.onProsePagesChange(onceFollowed(() => {
      const list = yjsDoc.getProsePageList();
      if (list.pageOrder.length === 0) return;
      runWithProvenance('remote-apply', () => {
        useRichTextPagesStore.getState().applyRemoteProsePageList(list);
      });
    }));

    // Handle remote canvas page-LIST changes (JP-339). Coarse bulk-merge from the
    // merged Y.Doc snapshot — `remote-apply` so the local pageStore→Y.Doc
    // subscription below skips it. The merge preserves each page's shapes, so an
    // MCP-added tab appears live without reload. Skipped when empty (the local
    // JSON-loaded pages stand).
    const unsubCanvasPages = yjsDoc.onCanvasPagesChange(onceFollowed(() => {
      const list = yjsDoc.getCanvasPageList();
      if (list.pageOrder.length === 0) return;
      runWithProvenance('remote-apply', () => {
        usePageStore.getState().applyRemoteCanvasPageList(list);
      });
    }));

    return () => {
      unsubShapes();
      unsubOrder();
      unsubMeta();
      unsubRefs();
      unsubFields();
      unsubSettings();
      unsubProsePages();
      unsubCanvasPages();
    };
  }, [isActive, getYjsDocument, sessionEpoch]);

  // Initialize the views from the Y.Doc once it holds the *complete* truth.
  //
  // - With a provider attached (online), that means BOTH the relay sync
  //   (`isSynced`) AND the local `y-indexeddb` load (`isIdbSynced`).
  // - With no provider (offline / pre-sign-in, JP-108 step 3 Stage 2), there is
  //   no relay to merge, so the complete truth is just the `y-indexeddb` state —
  //   adopt as soon as `isIdbSynced`. The same when the relay can't be reached
  //   (DSK-318): its state merges in when it can, as after a later sign-in.
  //
  // Adopting earlier would clobber the views with a partial Y.Doc.
  useEffect(() => {
    if (!isActive || !isIdbSynced) return;
    const isGone = joinRefusal === 'content-lost' || joinRefusal === 'unlisted';
    const docId = useCollaborationStore.getState().config?.documentId;
    const making = beingMade(docId);
    const unfollowed = making && !initializedRef.current ? getYjsDocument() : null;
    if (making && unfollowed && isUntouched(unfollowed)) {
      // What's here is all there is of it, so there's nothing to wait for but the
      // editor's code, if that hasn't been loaded.
      if (!fill(unfollowed, onScreen(), making.blank)) {
        void ensureProseSchema().then(() => setSchemaLoads((loads) => loads + 1), console.warn);
        return;
      }
      earlyEditsRef.current.forget();
      // The page that's shown is bound below, as after a switch of pages.
      initializedRef.current = true;
      adoptedEarlyRef.current = true;
      useCollaborationStore.getState()._setAdopted(true);
    }
    if (initializedRef.current) {
      // It was live here, and is gone from the workspace. If it comes back from
      // another device, that merges with what's here as if it hadn't been.
      if (isGone) adoptedEarlyRef.current = true;
      // Adopted before the relay answered: its state has merged only now.
      const early = isSynced && joinRefusal === null && adoptedEarlyRef.current ? getYjsDocument() : null;
      if (early) {
        adoptedEarlyRef.current = false;
        if (making && docId) {
          writeOver(early, outlineHere(onScreen()), outlineHere(making.blank));
          isAllThere(docId, making);
          runWithProvenance('remote-apply', () => adoptAllButShapes(early));
          adoptDetails(early, docId);
        }
        healProse(early);
      }
      return;
    }
    const yjsDoc = getYjsDocument();
    if (!yjsDoc) return;
    // Online: also wait for the relay's authoritative state before adopting.
    // There is none to wait for if the workspace has lost the content: what it
    // last synced here is the best there is then.
    const isOutOfReach = outOfReach && docId && isKnownToRelay(docId);
    // Nor for a new document: its sync data here has everything that was done in it.
    if (hasProvider && !isSynced && !isGone && !isOutOfReach && !making) return;
    // If the relay never told this device of the document, its Y.Doc has pages
    // made here offline at most. Adopted, those would seem to be all there is.
    const isWhole = isSynced || making !== undefined || wasEverSynced(yjsDoc);

    // JP-340: bind the active page's per-page surface first; its snapshot is what
    // loads into the render surface (`documentStore`). Other pages load lazily on
    // switch (the rebind effect below). The adopt branch keys off `hasAnyShapes()`
    // — content on ANY page — not just the active one, so a doc whose active page
    // is empty but other pages aren't still adopts (and marks initialized).
    // Before that, what was drawn on a page made offline with a build from before
    // DSK-318, and is only in the saved copy.
    if (docId && isWhole) pendingPagesForDoc(docId).forEach((pageId) => seedMissingShapes(yjsDoc, pageId));
    const stored = making && docId ? loadDocumentFromStorage(docId) : null;
    if (making && stored) takeDetails(yjsDoc, stored, making.blank);
    const initialPageId = usePageStore.getState().activePageId;
    const activeSnapshot = initialPageId
      ? yjsDoc.rebindActivePage(initialPageId)
      : { shapes: [], order: [] };

    if (isWhole && yjsDoc.hasAnyShapes()) {
      // The Y.Doc is the complete truth — replace the views with it. Safe in
      // both modes: online it's the idb+relay merge, offline it's the persisted
      // state for this exact doc's room.
      runWithProvenance('remote-apply', () => {
        const store = useDocumentStore.getState();
        store.clear();
        if (activeSnapshot.shapes.length > 0) {
          store.addShapes(activeSnapshot.shapes);
        }
        if (activeSnapshot.order.length > 0) {
          store.reorderShapes(activeSnapshot.order);
        }
        adoptAllButShapes(yjsDoc);
      });
      initializedRef.current = true;
    } else if (isSynced || making || isKnownAndEmpty(yjsDoc, initialPageId, earlyEditsRef.current)) {
      // The Y.Doc is empty AND the relay confirmed its state (`isSynced`), now or
      // when this device last had it (DSK-318) — the
      // doc is genuinely empty on the relay (the authoritative source). The
      // local view's cached shapes, if any, are stale, so ADOPT TO EMPTY: clear
      // only the VIEW. The Y.Doc is now the established (empty) truth and READY
      // FOR EDITS, so mark initialized — otherwise the doc-store→CRDT
      // subscription stays gated off and no edits ever reach the relay.
      //
      // We deliberately do NOT seed via `initializeFromState` here (JP-179): it
      // calls `shapes.clear()` on the SHARED Y.Doc, and with a provider attached
      // that broadcasts a CRDT deletion that wipes every peer's shapes (a proven
      // hazard — see seedClobber.proof.test.ts). A genuinely-new/just-promoted
      // doc never reaches this branch: its REST `saveToHost` populates the relay
      // first, so it syncs in via the `crdtShapes.size > 0` adopt above.
      runWithProvenance('remote-apply', () => {
        useDocumentStore.getState().clear();
        // A document without shapes can have all the rest.
        adoptAllButShapes(yjsDoc);
      });
      initializedRef.current = true;
    }
    // else: offline + a Y.Doc that doesn't know this page — defer (leave
    // `initializedRef` false). The
    // doc-store→CRDT subscription below stays gated off so an edit can't fork a
    // new identity; the engine will adopt once it goes online and syncs.

    if (initializedRef.current) {
      if (docId) adoptDetails(yjsDoc, docId);
      // JP-402: the adopted/seeded Y.Doc is now the established baseline — drop any
      // undo steps captured during seed/adopt so the user can't undo into an empty
      // or seed document.
      yjsDoc.clearUndoHistory();
      adoptedEarlyRef.current = hasProvider && !isSynced;
      healProse(yjsDoc);
      // The views now follow this Y.Doc; a write from here on lands in it rather
      // than being replaced by the adopt (DSK-194: importing into a new document).
      useCollaborationStore.getState()._setAdopted(true);
      earlyEditsRef.current.replay(yjsDoc);
    }
  }, [isActive, isSynced, isIdbSynced, hasProvider, outOfReach, joinRefusal, onOfflinePage, getYjsDocument, sessionEpoch, schemaLoads]);

  // A new document has its session before the workspace has the document, and
  // is joined as soon as it does, and the views follow what this device has.
  const sessionDocId = useCollaborationStore((state) => state.config?.documentId ?? null);
  const isMade = useDocumentRegistry((state) => sessionDocId !== null && state.getRecord(sessionDocId)?.type !== 'local');
  const isAdopted = useCollaborationStore((state) => state.isAdopted);
  useEffect(() => {
    if (isMade && isAdopted && isBeingMade(sessionDocId)) useCollaborationStore.getState().joinMade();
  }, [isMade, isAdopted, sessionDocId, sessionEpoch]);

  // The document can't go live now, and the views don't follow its Y.Doc, so
  // edits would be lost: it takes none until they do (`notLive.ts`). After the
  // adopt above, which may just have happened, so the store is read fresh. One
  // whose content the workspace lost takes none either way, until a copy has
  // been put back. One the workspace has nothing of at all does: nothing there
  // can replace them. Once a session has ended, it's for whatever ended it to
  // say.
  const waitIsOver = !hasProvider || outOfReach || joinRefusal === 'refused' || joinRefusal === 'back';
  useEffect(() => {
    const { isAdopted, config } = useCollaborationStore.getState();
    if (!config) return;
    if (isIdbSynced && joinRefusal === 'content-lost') setNotLive(config.documentId, 'content-lost');
    else if (isIdbSynced && waitIsOver && joinRefusal !== 'unlisted' && !isAdopted && !onOfflinePage) setNotLive(config.documentId, 'not-here-yet');
    else clearNotLive();
  }, [isIdbSynced, waitIsOver, joinRefusal, onOfflinePage, sessionEpoch]);

  // What a refusal means is asked at every one, so at every connection.
  useEffect(() => {
    const { config, joinRefusal: refusal } = useCollaborationStore.getState();
    if (config && refusal !== null && refusal !== 'back') void askAboutRefusal(config.documentId);
  }, [joinRefusals, sessionEpoch]);

  // And when the list has another version of a document that had no content:
  // somebody else may have put a copy back.
  useEffect(() => {
    const docId = useCollaborationStore.getState().config?.documentId;
    if (!docId || (joinRefusal !== 'content-lost' && joinRefusal !== 'unlisted')) return undefined;
    const listedVersion = () => useRelayDocumentStore.getState().relayDocuments[docId]?.serverVersion;
    let known = listedVersion();
    return useRelayDocumentStore.subscribe(() => {
      if (listedVersion() === known) return;
      known = listedVersion();
      void askAboutRefusal(docId);
    });
  }, [joinRefusal, sessionEpoch]);

  // JP-340: re-bind the active page's per-page shape surface and load it into the
  // render surface (`documentStore`) on a page switch. In collab the Y.Doc rebind
  // is the AUTHORITATIVE loader for the new active page — `pageStore.setActivePage`
  // defers its own `syncDocumentToCurrentPage` (which would be a stale/empty
  // snapshot for a remote-created page) to this. Reading the new page's shapes
  // straight out of the already-merged Y.Doc is what makes switching to a
  // remotely-created/edited page render its shapes live, with no reload (A2).
  //
  // The initial active-page bind+load is owned by the adopt effect above (which
  // sets `initializedRef`); this effect only handles subsequent switches — at
  // mount `initializedRef` is still false, so it no-ops until adopt completes.
  // A new document's first page is bound here, once its Y.Doc has been filled.
  useEffect(() => {
    if (!isActive || !initializedRef.current || !activePageId) return;
    const yjsDoc = getYjsDocument();
    if (!yjsDoc) return;
    const snapshot = yjsDoc.rebindActivePage(activePageId);
    runWithProvenance('remote-apply', () => {
      const store = useDocumentStore.getState();
      store.clear();
      if (snapshot.shapes.length > 0) store.addShapes(snapshot.shapes);
      if (snapshot.order.length > 0) store.reorderShapes(snapshot.order);
    });
  }, [isActive, activePageId, sessionEpoch, getYjsDocument, schemaLoads]);

  // Subscribe to local document store changes and sync to CRDT
  useEffect(() => {
    if (!isActive) return;

    // Subscribe to document store changes
    let seen = useDocumentStore.getState().shapes;
    const unsubscribe = useDocumentStore.subscribe(
      (state, prevState) => {
        // The engine answers a change with one of its own, to route connectors,
        // and that one is heard of first. So `prevState` can already hold what
        // was just drawn, and it isn't what was here before.
        const before = seen;
        seen = state.shapes;
        // Propagate only human-authored deltas. `remote-apply` is the bridge
        // re-applying an inbound CRDT change (skipping it prevents sync loops);
        // `load` is a programmatic whole-store load/replace — a document load,
        // page-switch, or undo/redo snapshot restore wipes-and-reloads
        // documentStore via `loadSnapshot`/`clear`. Diffing either as user edits
        // would broadcast CRDT tombstones to every client (the #59 mass-deletion
        // bug, JP-178/JP-192). `user-edit` and `programmatic` fall through and
        // propagate. This is the structural guarantee — no caller need remember
        // to set a suppression flag.
        const provenance = getProvenance();
        if (provenance === 'remote-apply' || provenance === 'load') return;

        // Belt-and-suspenders, deliberately KEPT (JP-194): also skip while
        // autosave is suppressed. This is COARSER than the provenance gate above
        // — `withAutoSaveSuppressed` covers the entire doc-load block
        // (`loadDocumentToPageStore`), whereas `'load'` provenance only covers the
        // synchronous `documentStore.loadSnapshot`/`clear` window. Any store write
        // during a load that doesn't route through those would slip the precise
        // gate but not this one. It caused painful CRDT debugging once; it stays
        // as cheap insurance against the #59 mass-deletion class.
        if (isAutoSaveSuppressed()) return;

        // Skip if collaboration not active
        if (!useCollaborationStore.getState().isActive) return;

        // Skip until the Y.Doc is the established truth (adopted/seeded). Pushing
        // edits into a not-yet-initialized Y.Doc would give them fresh CRDT
        // identities — for a relay-origin doc that hasn't synced yet, those
        // duplicate every shape on the first sync (JP-108 step 3 hard
        // constraint). Once `initializedRef` is set the Y.Doc owns the content
        // and live edits flow normally, after the ones noted here (DSK-318).
        if (!initializedRef.current) {
          const pageId = usePageStore.getState().activePageId;
          if (pageId) earlyEditsRef.current.note(pageId, state.shapes, before);
          return;
        }

        // JP-340: no off-page guard. The local→CRDT diff below pushes the active
        // page's shapes into the bound `shapes:<activePageId>` surface, which the
        // rebind effect keeps pointed at the active page — so an edit always lands
        // on the right page. (This replaced the JP-341 read-only stopgap.)

        // Detect shape changes
        const currentIds = new Set(Object.keys(state.shapes));
        const prevIds = new Set(Object.keys(prevState.shapes));

        // Find added shapes
        for (const id of currentIds) {
          if (!prevIds.has(id)) {
            const shape = state.shapes[id];
            if (shape) syncShape(shape);
          }
        }

        // Find updated shapes
        for (const id of currentIds) {
          if (prevIds.has(id)) {
            const current = state.shapes[id];
            const prev = prevState.shapes[id];
            // Simple reference check - if different object, sync it
            if (current && current !== prev) {
              syncShape(current);
            }
          }
        }

        // Tripwire (JP-178): a wholesale deletion (N>0 → 0) reaching the CRDT on
        // 'edit' provenance is either a genuine select-all+delete (fine) or a
        // future bulk path that forgot the 'replace' tag (a regression). We
        // can't distinguish them without per-op provenance, so this is a
        // dev-only, NON-blocking canary — never block, a real delete-all must
        // still propagate. The guarantee is the 'replace' guard above; this is
        // just an early-warning signal.
        if (
          import.meta.env.DEV &&
          prevIds.size > 0 &&
          currentIds.size === 0
        ) {
          // eslint-disable-next-line no-console
          console.error(
            '[useCollaborationSync] wholesale deletion propagated to the CRDT ' +
              `(${prevIds.size} → 0 shapes). Expected only on a user select-all+delete; ` +
              'if this fired during a load/page-switch/teardown, a bulk path is ' +
              "missing the documentStore 'replace' tag (JP-178).",
          );
        }

        // Find deleted shapes
        for (const id of prevIds) {
          if (!currentIds.has(id)) {
            syncDeleteShape(id);
          }
        }

        // Sync shape order if changed
        if (state.shapeOrder !== prevState.shapeOrder) {
          syncShapeOrder(state.shapeOrder);
        }
      }
    );

    return unsubscribe;
  }, [isActive, syncShape, syncDeleteShape, syncShapeOrder]);

  // Subscribe to local reference-library changes and sync to the CRDT (JP-89).
  // Mirrors the shape subscription: same provenance + autosave-suppression +
  // initialized gates, and a per-item diff (INVARIANT A — `set`/`delete` by id,
  // never a whole-map rewrite) so a concurrent MCP/peer add is never clobbered.
  useEffect(() => {
    if (!isActive) return undefined;

    const unsubscribe = useReferenceStore.subscribe((state, prevState) => {
      const provenance = getProvenance();
      if (provenance === 'remote-apply' || provenance === 'load') return;
      if (isAutoSaveSuppressed()) return;
      if (!useCollaborationStore.getState().isActive) return;
      if (!initializedRef.current) return;

      const curIds = new Set(Object.keys(state.items));
      const prevIds = new Set(Object.keys(prevState.items));

      // Added or updated items → per-item set.
      for (const id of curIds) {
        const cur = state.items[id];
        if (!cur) continue;
        if (!prevIds.has(id) || cur !== prevState.items[id]) syncReference(cur);
      }
      // Deleted items → per-item delete.
      for (const id of prevIds) {
        if (!curIds.has(id)) syncDeleteReference(id);
      }
      // Active style change.
      if (state.activeStyle !== prevState.activeStyle) syncReferenceStyle(state.activeStyle);
    });

    return unsubscribe;
  }, [isActive, syncReference, syncDeleteReference, syncReferenceStyle]);

  // Subscribe to local field-library changes and sync to the CRDT (Phase 3b).
  // Mirrors the reference subscription: same provenance + autosave-suppression +
  // initialized gates, and a per-item diff by NAME (INVARIANT A — `set`/`delete`,
  // never a whole-map rewrite) so a concurrent MCP/peer set is never clobbered.
  // Computed fields (today/now) never enter `fieldStore.fields`, so they're never
  // synced — by design (each client resolves them live).
  useEffect(() => {
    if (!isActive) return undefined;

    const unsubscribe = useFieldStore.subscribe((state, prevState) => {
      const provenance = getProvenance();
      if (provenance === 'remote-apply' || provenance === 'load') return;
      if (isAutoSaveSuppressed()) return;
      if (!useCollaborationStore.getState().isActive) return;
      if (!initializedRef.current) return;

      const curNames = new Set(Object.keys(state.fields));
      const prevNames = new Set(Object.keys(prevState.fields));

      // Added or value-changed fields → per-item set.
      for (const name of curNames) {
        const cur = state.fields[name];
        if (!cur) continue;
        if (!prevNames.has(name) || cur !== prevState.fields[name]) syncField(cur);
      }
      // Deleted fields → per-item delete.
      for (const name of prevNames) {
        if (!curNames.has(name)) syncDeleteField(name);
      }
    });

    return unsubscribe;
  }, [isActive, syncField, syncDeleteField]);

  // Subscribe to local document-settings changes and sync to the CRDT (DSK-246).
  // Same gates as the libraries above, and a per-key diff (INVARIANT A — set or
  // delete one setting, never a whole-map rewrite), so a peer's concurrent
  // change to another setting survives. The store keeps an unchanged setting's
  // identity, so only the keys that changed are sent.
  useEffect(() => {
    if (!isActive) return undefined;

    const unsubscribe = useDocumentSettingsStore.subscribe((state, prevState) => {
      const provenance = getProvenance();
      if (provenance === 'remote-apply' || provenance === 'load') return;
      if (isAutoSaveSuppressed()) return;
      if (!useCollaborationStore.getState().isActive) return;
      if (!initializedRef.current) return;

      const keys = new Set([...Object.keys(state.settings), ...Object.keys(prevState.settings)]);
      for (const key of keys) {
        const cur = state.settings[key];
        if (cur !== prevState.settings[key]) syncDocumentSetting(key, cur);
      }
    });

    return unsubscribe;
  }, [isActive, syncDocumentSetting]);

  // Subscribe to local prose page-LIST changes and sync to the CRDT (JP-339).
  // Mirrors the reference/field subscriptions: same provenance +
  // autosave-suppression + initialized gates. The diff is META-ONLY — page
  // `content` has its own `prose:<id>` channel, so we compare name/color and set
  // membership (NOT object identity, which `updatePageContent` would churn) and
  // sync the tab order separately. A page-switch (`setActivePage`) only moves
  // `activePageId` — which is deliberately client-local — so it produces no sync.
  useEffect(() => {
    if (!isActive) return undefined;

    const unsubscribe = useRichTextPagesStore.subscribe((state, prevState) => {
      const provenance = getProvenance();
      if (provenance === 'remote-apply' || provenance === 'load') return;
      if (isAutoSaveSuppressed()) return;
      if (!useCollaborationStore.getState().isActive) return;
      if (!initializedRef.current) return;

      const curIds = new Set(Object.keys(state.pages));
      const prevIds = new Set(Object.keys(prevState.pages));

      // Added or metadata-changed pages → per-item set (ignore `content`).
      state.pageOrder.forEach((id, index) => {
        const cur = state.pages[id];
        if (!cur) return;
        if (prosePageMetaChanged(prevState.pages[id], cur)) {
          syncProsePage(synthesizeProsePageMeta(cur, index));
        }
      });

      // Deleted pages → per-item delete.
      for (const id of prevIds) {
        if (!curIds.has(id)) syncDeleteProsePage(id);
      }

      // Tab reorder → rewrite the order array (mirrors shapeOrder).
      if (state.pageOrder !== prevState.pageOrder) {
        syncProsePageOrder(state.pageOrder);
      }
    });

    return unsubscribe;
  }, [isActive, syncProsePage, syncDeleteProsePage, syncProsePageOrder]);

  // Subscribe to local canvas page-LIST changes and sync to the CRDT (JP-339).
  // Mirrors the prose page-list subscription: same provenance +
  // autosave-suppression + initialized gates. The diff is META-ONLY — a page's
  // `shapes`/`shapeOrder` have their own active-page channel (the documentStore
  // subscription above), so we compare `name` and set membership (NOT object
  // identity, which a shape-save into `pages[active]` would churn) and sync the
  // tab order separately. A page-switch (`setActivePage`) only moves
  // `activePageId` (kept client-local) + saves shapes — neither is a meta change,
  // so no sync.
  useEffect(() => {
    if (!isActive) return undefined;

    const unsubscribe = usePageStore.subscribe((state, prevState) => {
      const provenance = getProvenance();
      if (provenance === 'remote-apply' || provenance === 'load') return;
      if (isAutoSaveSuppressed()) return;
      if (!useCollaborationStore.getState().isActive) return;
      if (!initializedRef.current) return;

      const curIds = new Set(Object.keys(state.pages));
      const prevIds = new Set(Object.keys(prevState.pages));

      // Added or renamed pages → per-item set (ignore shapes/shapeOrder).
      for (const id of curIds) {
        const cur = state.pages[id];
        if (!cur) continue;
        const prev = prevState.pages[id];
        if (!prev || prev.name !== cur.name) {
          const meta: CanvasPageMeta = {
            id,
            name: cur.name,
            createdAt: cur.createdAt,
            modifiedAt: cur.modifiedAt,
          };
          syncCanvasPage(meta);
          // A page added here with shapes already in it (a duplicate) has no
          // other way into the shared document: only the open page's shapes
          // stream live. Seed them, or the copy opens empty for everyone
          // (DSK-260). Additive by shape id, so a repeat is a no-op.
          if (!prev && cur.shapeOrder.length > 0) {
            useCollaborationStore
              .getState()
              .getYjsDocument()
              ?.seedPageShapes(id, Object.values(cur.shapes), cur.shapeOrder);
          }
        }
      }

      // Deleted pages → per-item delete.
      for (const id of prevIds) {
        if (!curIds.has(id)) syncDeleteCanvasPage(id);
      }

      // Tab reorder → rewrite the order array (mirrors shapeOrder).
      if (state.pageOrder !== prevState.pageOrder) {
        syncCanvasPageOrder(state.pageOrder);
      }
    });

    return unsubscribe;
  }, [isActive, syncCanvasPage, syncDeleteCanvasPage, syncCanvasPageOrder]);

  // JP-335: reconnect handoff for pages created offline (pending-sync). Once the
  // session has a live, synced, authenticated relay exchange, every pending
  // page's meta (+ canvas shapes) is (re)emitted into the CRDT and its marker
  // clears. On the common path (room seeded/adopted, `initializedRef` true) the
  // page-list subscriptions above already put the meta in the Y.Doc and the
  // bridge captured shapes as they were drawn — the re-emit is an idempotent
  // no-op and this effect just clears markers. On the un-adopted edge (empty
  // room offline, subscriptions gated) it's the correctness path: without it the
  // fragment would sync while the meta never does (an orphaned, list-invisible
  // page). The prose FRAGMENT itself needs no push — the editor wrote it into
  // the shared Y.Doc directly (y-prosemirror) and the sync exchange carried it.
  //
  // `syncEpoch` is the re-fire dep (JP-423): it bumps once per COMPLETED
  // handshake, so the handoff re-runs after every reconnect but never fires on
  // an auth flicker before the new connection's sync step 2 merged relay
  // state (its predecessor dep, connection-status === authenticated, could).
  // The non-reactive live check below still guards the other direction: an
  // effect re-run while disconnected (e.g. a remount at epoch ≥ 1) must not
  // re-emit + clear markers — a cleared marker ends the REST body-withhold,
  // and a queued replay carrying the page's HTML before the CRDT handoff
  // lands would re-open the JP-282 double.
  const syncEpoch = useCollaborationStore((s) => s.syncEpoch);
  useEffect(() => {
    if (!isActive || !hasProvider || syncEpoch === 0) return;
    if (useConnectionStore.getState().status !== 'authenticated') return;
    const docId = useCollaborationStore.getState().config?.documentId;
    if (!docId) return;
    const pendingIds = pendingPagesForDoc(docId);
    if (pendingIds.length === 0) return;
    const yjsDoc = getYjsDocument();
    if (!yjsDoc) return;

    const proseState = useRichTextPagesStore.getState();
    const pageState = usePageStore.getState();
    for (const pageId of pendingIds) {
      const prose = proseState.pages[pageId];
      // Another tab made it, and hands it over itself: until then it's waiting.
      if (!prose && !pageState.pages[pageId]) continue;
      if (prose) {
        syncProsePage(synthesizeProsePageMeta(prose, proseState.pageOrder.indexOf(pageId)));
      }

      const canvas = pageState.pages[pageId];
      if (canvas) {
        const canvasMeta: CanvasPageMeta = {
          id: pageId,
          name: canvas.name,
          createdAt: canvas.createdAt,
          modifiedAt: canvas.modifiedAt,
        };
        syncCanvasPage(canvasMeta);
        // Push the page's offline-drawn shapes from the committed pageStore
        // snapshot (NOT documentStore — the adopt effect may have just cleared
        // the view). Not the ones the bridge already captured live: those may
        // have changed since the snapshot (DSK-318).
        seedMissingShapes(yjsDoc, pageId);
        // If the pending page is the active one and the adopt effect just
        // loaded its (previously empty) Y.Doc snapshot into the view, reload it
        // now that the seed landed.
        if (pageState.activePageId === pageId) {
          const snapshot = yjsDoc.rebindActivePage(pageId);
          runWithProvenance('remote-apply', () => {
            const store = useDocumentStore.getState();
            store.clear();
            if (snapshot.shapes.length > 0) store.addShapes(snapshot.shapes);
            if (snapshot.order.length > 0) store.reorderShapes(snapshot.order);
          });
        }
      }

      usePendingSyncPages.getState().clearPending(pageId);
    }
  }, [
    isActive,
    hasProvider,
    syncEpoch,
    sessionEpoch,
    getYjsDocument,
    syncProsePage,
    syncCanvasPage,
  ]);
}

/**
 * Check if collaboration sync is currently applying remote changes.
 * Useful for preventing redundant operations.
 */
export function isRemoteSyncInProgress(): boolean {
  return getProvenance() === 'remote-apply';
}

export default useCollaborationSync;
