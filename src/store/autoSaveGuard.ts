/**
 * Shared guard for suppressing the `useAutoSave` store subscribers
 * during operations that mutate the document/page/richText stores as a
 * side-effect of saving or loading (not as a real user edit).
 *
 * Without this, loading a document at boot or after reattach would fire
 * the subscribers, mark dirty, and trigger an autosave on the next
 * debounce tick — pushing the just-loaded content back to the relay as
 * a fresh version every time the app starts.
 */

let depth = 0;

export function isAutoSaveSuppressed(): boolean {
  return depth > 0;
}

/**
 * Run `fn` with autosave subscribers suppressed. Nestable — only the
 * outermost caller flips the flag back off.
 */
export function withAutoSaveSuppressed<T>(fn: () => T): T {
  depth++;
  try {
    return fn();
  } finally {
    depth--;
  }
}

// Registered by useAutoSave on first install. Lives here (not in the
// hook module) so persistenceStore can import the flush helper without
// creating a hook ⇄ store circular import.
let flushImpl: (() => void) | null = null;

export function registerAutoSaveFlush(fn: () => void): void {
  flushImpl = fn;
}

/**
 * Flush any pending debounced autosave. Safe to call before the hook
 * has installed — no-op until it has.
 */
export function flushAutoSaveNow(): void {
  flushImpl?.();
}

// Also registered by useAutoSave: drop a pending debounced save without running
// it. For when the open document was just deleted (DSK-292): saving it would
// write it back under its own id.
let cancelImpl: (() => void) | null = null;

export function registerAutoSaveCancel(fn: () => void): void {
  cancelImpl = fn;
}

/** Drop any pending debounced autosave. No-op until useAutoSave has installed. */
export function cancelPendingAutoSave(): void {
  cancelImpl?.();
}

// Also registered by useAutoSave on install: an unconditional save, where the
// flush above only runs a pending one. The command registry's Mod+S saves
// through this, so the engine never imports the hook (DSK-203).
let saveNowImpl: (() => void) | null = null;

export function registerSaveNow(fn: () => void): void {
  saveNowImpl = fn;
}

/** Save the open document now (Mod+S). No-op until useAutoSave has installed. */
export function requestSaveNow(): void {
  saveNowImpl?.();
}

// Work that must finish against the open document before another replaces it,
// such as a page deletion still waiting out its Undo (DSK-260). Its owners
// register here, so the persistence store never imports them.
const beforeDocumentSwitch = new Set<() => void>();

/** Register work to run before the open document is replaced. Returns an unregister. */
export function onBeforeDocumentSwitch(fn: () => void): () => void {
  beforeDocumentSwitch.add(fn);
  return () => {
    beforeDocumentSwitch.delete(fn);
  };
}

/** Run the registered work. The switching paths call this, then flush the autosave. */
export function runBeforeDocumentSwitch(): void {
  for (const fn of beforeDocumentSwitch) {
    try {
      fn();
    } catch (error) {
      console.error('[autosave] work before a document switch failed:', error);
    }
  }
}

// Work that follows a reload of the open document in place (a reattach, Move
// to Personal of it, an in-place restore): its pages were replaced, while work
// waiting on them carries on, such as a page deletion's Undo. Its owners
// register here too.
const afterDocumentReload = new Set<() => void>();

/** Register work to run after the open document's pages are replaced in place. Returns an unregister. */
export function onAfterDocumentReload(fn: () => void): () => void {
  afterDocumentReload.add(fn);
  return () => {
    afterDocumentReload.delete(fn);
  };
}

/** Run the registered work. loadRemoteDocument calls this after reloading the open document. */
export function runAfterDocumentReload(): void {
  for (const fn of afterDocumentReload) {
    try {
      fn();
    } catch (error) {
      console.error('[autosave] work after a document reload failed:', error);
    }
  }
}
