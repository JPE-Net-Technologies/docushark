/**
 * New workspace documents that the workspace doesn't have yet with everything
 * that was done in them: it's still being asked to make them, or their first sync
 * hasn't come through.
 *
 * Somebody who pressed New goes on writing meanwhile, for a fraction of a second
 * or, on a poor connection, for many. So such a document has its session from
 * the start, the views follow its Y.Doc from the start, and that is kept on this
 * device from the start. Only its sync data ever goes to the workspace: however
 * often and whenever it does, everything is there once. Nobody else has had the
 * document, so what the workspace makes of the blank one that it's sent never
 * replaces what's here (`collaboration/handOver.ts`).
 *
 * One that's left before that, or closed with the app, goes on when it's opened
 * again, or in the background (`collaboration/finishMaking.ts`). So they're
 * remembered on this device, each under a key of its own: a list would be
 * written whole by every tab.
 */
import { create } from 'zustand';
import { isOpenDocument } from '../collaboration/openDocumentSource';
import type { DiagramDocument } from '../types/Document';

export interface Making {
  /** The document as the workspace was asked to make it. */
  blank: DiagramDocument;
  /** The workspace that was asked. */
  workspaceId: string;
}

const KEY = 'docushark-being-made-';

/** Those that an earlier start of the app, or another tab, hadn't done with. */
function remembered(): Record<string, Making> {
  const making: Record<string, Making> = {};
  if (typeof localStorage === 'undefined') return making;
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(KEY)) continue;
    try {
      making[key.slice(KEY.length)] = JSON.parse(localStorage.getItem(key)!) as Making;
    } catch {
      localStorage.removeItem(key);
    }
  }
  return making;
}

const useBeingMadeStore = create<{ making: Readonly<Record<string, Making>> }>(() => ({ making: remembered() }));

// Another tab has begun one, or is done with it. If it's open here as well, its session finds that out.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', ({ key }) => {
    if (!key?.startsWith(KEY)) return;
    const docId = key.slice(KEY.length);
    const { [docId]: now } = remembered();
    if (now || !isOpenDocument(docId)) set(docId, now);
  });
}

function set(docId: string, made: Making | undefined): void {
  useBeingMadeStore.setState(({ making: { [docId]: _before, ...making } }) => ({ making: made ? { ...making, [docId]: made } : making }));
}

export const isBeingMade = (docId: string | null | undefined): boolean => beingMade(docId) !== undefined;

/** What the workspace was asked for, while it is. */
export const beingMade = (docId: string | null | undefined): Making | undefined =>
  docId ? useBeingMadeStore.getState().making[docId] : undefined;

/** The ids of those that a workspace was asked for. */
export const beingMadeFor = (workspaceId: string): string[] =>
  Object.entries(useBeingMadeStore.getState().making).flatMap(([id, made]) => (made.workspaceId === workspaceId ? [id] : []));

/** Without room to `keep` it on this device, it's remembered for as long as the app runs. */
export function startMaking(blank: DiagramDocument, workspaceId: string, keep: (key: string, value: string) => boolean): void {
  const made: Making = { blank, workspaceId };
  keep(`${KEY}${blank.id}`, JSON.stringify(made));
  set(blank.id, made);
}

/** It's in the workspace with everything that was done in it, or it won't be. */
export function doneMaking(docId: string): void {
  if (!isBeingMade(docId)) return;
  localStorage.removeItem(`${KEY}${docId}`);
  set(docId, undefined);
}

/** Reactive form of {@link isBeingMade}. */
export const useBeingMade = (docId: string | null): boolean =>
  useBeingMadeStore(({ making }) => docId !== null && making[docId] !== undefined);

/**
 * A document that the workspace didn't take goes on as a personal one, under
 * another id (`keepAsPersonal`). What began under the first, such as an Undo, asks
 * for the one it has now. Whoever has it open hears of it, before anything changes
 * on the screen.
 */
const idsNow = new Map<string, string>();
const heardBy = new Set<(docId: string) => void>();
export const currentIdOf = (docId: string): string => idsNow.get(docId) ?? docId;
export function goOnAs(docId: string, id: string): void {
  idsNow.set(docId, id);
  heardBy.forEach((heard) => heard(docId));
}
export function onGoingOnAs(heard: (docId: string) => void): () => void {
  heardBy.add(heard);
  return () => void heardBy.delete(heard);
}
