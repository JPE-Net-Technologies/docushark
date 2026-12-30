/**
 * Auto-save hook for automatic document persistence.
 *
 * The actual subscription/timer machinery lives at module scope so that
 * calling `useAutoSave()` from multiple components (App, toolbar, status
 * indicator) doesn't create N independent debounced timers — that bug
 * caused every user edit to fire one PUT to the relay per call site.
 */

import { useEffect, useState, useCallback } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { usePageStore } from '../store/pageStore';
import { usePersistenceStore, AUTO_SAVE_DEBOUNCE, isRelayDocId, wasDeletedElsewhere } from '../store/persistenceStore';
import { useRichTextStore } from '../store/richTextStore';
import { useRichTextPagesStore, type RichTextPage } from '../store/richTextPagesStore';
import { prosePageMetaChanged } from '../collaboration/proseInvariant';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { useFieldStore } from '../store/fieldStore';
import { useReferenceStore } from '../store/referenceStore';
import { useWhiteboardStore } from '../store/whiteboardStore';
import {
  isAutoSaveSuppressed,
  withAutoSaveSuppressed,
  registerAutoSaveCancel,
  registerAutoSaveFlush,
  registerSaveNow,
} from '../store/autoSaveGuard';

export type AutoSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

export interface UseAutoSaveOptions {
  enabled?: boolean;
  debounceMs?: number;
  onSave?: () => void;
  onError?: (error: Error) => void;
}

export interface UseAutoSaveResult {
  status: AutoSaveStatus;
  isDirty: boolean;
  lastSavedAt: number | null;
  saveNow: () => void;
}

// ============ Module-level singleton state ============

let installed = false;
let installedDebounceMs = AUTO_SAVE_DEBOUNCE;
let timeoutId: ReturnType<typeof setTimeout> | null = null;
let pendingSave = false;
let status: AutoSaveStatus = 'idle';
const statusListeners = new Set<() => void>();
const onSaveListeners = new Set<() => void>();
const onErrorListeners = new Set<(err: Error) => void>();

function setStatus(next: AutoSaveStatus): void {
  // Only a change is news. Every document change schedules a save, so
  // announcing 'pending' each time re-rendered every `useAutoSave()` caller,
  // App and the whole tree under it, on every frame of a drag (DSK-26).
  if (status === next) return;
  status = next;
  statusListeners.forEach((fn) => fn());
}

/** The document has unsaved changes. It's marked also when there's no room to write the mark down. */
function markUnsaved(): void {
  try {
    usePersistenceStore.getState().markDirty();
  } catch (err) {
    console.warn('No room to note that the document has unsaved changes:', err);
  }
}

function performSave(): void {
  if (!usePersistenceStore.getState().autoSaveEnabled) return;
  try {
    setStatus('saving');
    withAutoSaveSuppressed(() => {
      usePersistenceStore.getState().saveDocument();
      useRichTextStore.getState().clearDirty();
    });
    pendingSave = false;
    setStatus('saved');
    onSaveListeners.forEach((fn) => fn());
    setTimeout(() => {
      if (status === 'saved') setStatus('idle');
    }, 2000);
  } catch (err) {
    // It stays pending: there may be room by the time the document is left, or
    // with the next change. So the text counts as changed again from here on.
    useRichTextStore.getState().clearDirty();
    // Taken for saved, if it was only the list of documents that didn't fit.
    markUnsaved();
    setStatus('error');
    const error = err instanceof Error ? err : new Error(String(err));
    onErrorListeners.forEach((fn) => fn(error));
  }
}

function scheduleDebouncedSave(): void {
  if (!usePersistenceStore.getState().autoSaveEnabled) return;
  if (timeoutId) clearTimeout(timeoutId);
  setStatus('pending');
  pendingSave = true;
  timeoutId = setTimeout(performSave, installedDebounceMs);
}

/** Whether a writing page was added, removed, or had its name, colour, order, parent or mirror changed. Text alone doesn't count. */
function writingPagesChanged(prev: Record<string, RichTextPage>, next: Record<string, RichTextPage>): boolean {
  if (prev === next) return false;
  for (const [id, page] of Object.entries(next)) {
    if (prosePageMetaChanged(prev[id], page)) return true;
  }
  return Object.keys(prev).some((id) => !(id in next));
}

/**
 * Whether the open document has any. `pendingSave` doesn't say: a save that failed
 * stays pending, and its document can be closed by now.
 */
const hasUnsavedChanges = (): boolean => usePersistenceStore.getState().isDirty;

function flushNow(): void {
  if (timeoutId) {
    clearTimeout(timeoutId);
    timeoutId = null;
  }
  performSave();
}


/**
 * Install subscriptions and the unload-flush handler. Idempotent — safe
 * to call from every `useAutoSave()` site; only the first call actually
 * wires things up.
 */
function install(debounceMs: number): void {
  if (installed) return;
  installed = true;
  installedDebounceMs = debounceMs;

  registerAutoSaveFlush(() => {
    // Leaving a document stores it once more, but for one that another tab has
    // deleted: that would bring it back, with nothing new in it.
    const isWaiting = pendingSave && hasUnsavedChanges();
    if (!isWaiting && (!timeoutId || wasDeletedElsewhere())) return;
    flushNow();
  });
  registerAutoSaveCancel(() => {
    if (timeoutId) clearTimeout(timeoutId);
    timeoutId = null;
    if (pendingSave) setStatus('idle');
    pendingSave = false;
  });
  registerSaveNow(saveNow);

  const documentChanged = (): void => {
    if (isAutoSaveSuppressed()) return;
    markUnsaved();
    scheduleDebouncedSave();
  };

  useDocumentStore.subscribe(documentChanged);

  usePageStore.subscribe((state, prevState) => {
    if (state.pages !== prevState.pages || state.pageOrder !== prevState.pageOrder) {
      documentChanged();
    }
  });

  useRichTextStore.subscribe((state, prevState) => {
    if (state.isDirty && !prevState.isDirty) {
      documentChanged();
    }
  });

  // The writing pages are part of the document too: adding, renaming,
  // recolouring, reordering or deleting one saves it, as the diagram pages do
  // above (DSK-280). Opening another page changes only `activePageId`, which
  // isn't a change to the document. A page's text is left to the editor's
  // dirty flag above, so typing keeps its save rhythm.
  useRichTextPagesStore.subscribe((state, prevState) => {
    if (state.pageOrder !== prevState.pageOrder || writingPagesChanged(prevState.pages, state.pages)) {
      documentChanged();
    }
  });

  // A document setting is part of the document, such as its font (DSK-246).
  useDocumentSettingsStore.subscribe((state, prevState) => {
    if (state.settings !== prevState.settings) {
      documentChanged();
    }
  });

  // So are its references, its fields and its whiteboard's notes. Whether the
  // whiteboard is open, and at which board, isn't a change to the document.
  useReferenceStore.subscribe((state, prevState) => {
    if (
      state.items !== prevState.items ||
      state.itemOrder !== prevState.itemOrder ||
      state.activeStyle !== prevState.activeStyle
    ) {
      documentChanged();
    }
  });
  useFieldStore.subscribe((state, prevState) => {
    if (state.fields !== prevState.fields || state.order !== prevState.order) {
      documentChanged();
    }
  });
  useWhiteboardStore.subscribe((state, prevState) => {
    if (state.boards !== prevState.boards || state.boardOrder !== prevState.boardOrder) {
      documentChanged();
    }
  });

  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (hasUnsavedChanges()) {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      try {
        usePersistenceStore.getState().saveDocument();
      } catch (err) {
        console.error('Failed to save on unload:', err);
        markUnsaved(); // as above, or it would close without a word
      }
    }
    if (usePersistenceStore.getState().isDirty) {
      e.preventDefault();
      e.returnValue = 'You have unsaved changes. Are you sure you want to leave?';
      return e.returnValue;
    }
    return undefined;
  });

  // `beforeunload` is unreliable on mobile / iOS PWAs (it often doesn't fire
  // when the app is backgrounded or swiped away). Flush on the events that
  // *do* fire there — `visibilitychange` → hidden and `pagehide` — so a
  // pending debounced edit isn't lost when a PWA goes to the background.
  const flushOnHide = (): void => {
    if (!hasUnsavedChanges()) return;
    try {
      flushNow();
    } catch (err) {
      console.error('Failed to flush autosave on hide:', err);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnHide();
  });
  window.addEventListener('pagehide', flushOnHide);

  // Another window can have this document open too, and shows what's stored of
  // it. So it's stored before anyone gets to work there. A workspace's document
  // reaches the other window by itself.
  window.addEventListener('blur', () => {
    if (!isRelayDocId(usePersistenceStore.getState().currentDocumentId)) flushOnHide();
  });
}

/**
 * Save the open document now: Mod+S and the toolbar's save button (DSK-203).
 * The autosave path itself, so a pending debounced save is folded in rather
 * than run twice, and a guest's read-only snapshot still never saves.
 */
export function saveNow(): void {
  flushNow();
}

// ============ React hooks ============

/**
 * Install autosave without listening to it: for the app root (DSK-32). A save
 * cycle turns the status pending, saving, saved and idle, and flips the
 * document's unsaved flag and saved time; a root listening to any of that
 * re-renders, with everything under it, several times a save. Read the status
 * where it's shown, through {@link useAutoSave}.
 */
export function useAutoSaveInstall(options: UseAutoSaveOptions = {}): void {
  const { enabled = true, debounceMs = AUTO_SAVE_DEBOUNCE, onSave, onError } = options;

  // Install on first mount (idempotent across all call sites).
  useEffect(() => {
    if (enabled) install(debounceMs);
  }, [enabled, debounceMs]);

  // Forward per-instance callbacks into the singleton's listener sets.
  useEffect(() => {
    if (!onSave) return undefined;
    onSaveListeners.add(onSave);
    return () => {
      onSaveListeners.delete(onSave);
    };
  }, [onSave]);

  useEffect(() => {
    if (!onError) return undefined;
    onErrorListeners.add(onError);
    return () => {
      onErrorListeners.delete(onError);
    };
  }, [onError]);
}

/**
 * Autosave's status, for the component that shows it: it re-renders as a save
 * goes pending, saving, saved and idle. Installs autosave too, idempotently.
 */
export function useAutoSave(options: UseAutoSaveOptions = {}): UseAutoSaveResult {
  useAutoSaveInstall(options);

  // Force a re-render when status changes so consumers see it.
  const [, force] = useState(0);
  useEffect(() => {
    const listener = () => force((n) => n + 1);
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }, []);

  const isDirty = usePersistenceStore((s) => s.isDirty);
  const lastSavedAt = usePersistenceStore((s) => s.lastSavedAt);

  const save = useCallback(() => saveNow(), []);

  return { status, isDirty, lastSavedAt, saveNow: save };
}
