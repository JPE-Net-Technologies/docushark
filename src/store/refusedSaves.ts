/**
 * Workspace documents whose save the workspace refused for good (DSK-315): too
 * large, out of storage, no longer editable, or changed there meanwhile. Such a
 * save isn't queued, so its work is in the copy stored on this device alone,
 * and the copy must stay whatever room a write needs (`storageRoom.ts`).
 *
 * The listing can't tell: a rename or a collaborator's edit elsewhere, a
 * restore, or another device's clock makes it newer than the copy without its
 * holding the copy's work. So the refusal is written down, with the time of the
 * refused save, until a save at least as new goes through or the document
 * leaves this device.
 *
 * No imports: the stores that forget them are imported by the code that keeps
 * them, as with `keptFiles.ts`.
 */

/** `{ [docId]: modifiedAt of the newest refused save }` */
export const REFUSED_SAVES_KEY = 'docushark-refused-saves';

/**
 * The refused saves, by document. Null when they're written down but can't be
 * read: then no copy can be told to hold nothing refused.
 */
export function readRefusedSaves(): Record<string, number> | null {
  const text = localStorage.getItem(REFUSED_SAVES_KEY);
  if (text === null) return {};
  try {
    const refused = JSON.parse(text) as unknown;
    if (!refused || typeof refused !== 'object' || Array.isArray(refused)) return null;
    return Object.fromEntries(
      Object.entries(refused as Record<string, unknown>).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number',
      ),
    );
  } catch {
    return null;
  }
}

/** Whether a document's copy holds a refused save, or can't be told not to. */
export function holdsRefusedSave(docId: string): boolean {
  const refused = readRefusedSaves();
  return refused === null || refused[docId] !== undefined;
}

/**
 * Whether a refused save of the document is written down. Unlike
 * `holdsRefusedSave`, unreadable marks don't count: they say nothing of this
 * document, so they mustn't put its stored copy before a newer one.
 */
export function hasRefusedSaveMark(docId: string): boolean {
  return readRefusedSaves()?.[docId] !== undefined;
}

/** The refused saves with one more, or null when there's nothing to write: the document's newer one is already there, or the marks are unreadable. */
export function withRefusedSave(docId: string, modifiedAt: number): Record<string, number> | null {
  const refused = readRefusedSaves();
  // Unreadable marks already keep every copy (`holdsRefusedSave`): writing one
  // mark over them would let the others' copies go.
  if (refused === null || (refused[docId] ?? -Infinity) >= modifiedAt) return null;
  return { ...refused, [docId]: modifiedAt };
}

function write(refused: Record<string, number>): void {
  if (Object.keys(refused).length === 0) localStorage.removeItem(REFUSED_SAVES_KEY);
  else localStorage.setItem(REFUSED_SAVES_KEY, JSON.stringify(refused));
}

/**
 * A save went through: the copy holds nothing the workspace refused, unless a
 * newer save was refused meanwhile.
 */
export function forgetRefusedSave(docId: string, savedAt: number): void {
  const refused = readRefusedSaves();
  const at = refused?.[docId];
  if (at === undefined || at > savedAt) return;
  delete refused![docId];
  try {
    write(refused!);
  } catch {
    // Smaller than before, so room isn't why. The copy stays a while longer.
  }
}

/** The documents left this device: their copies went with them, or went to Trash. */
export function forgetRefusedSaves(docIds: Iterable<string>): void {
  const refused = readRefusedSaves();
  if (!refused) return;
  const before = Object.keys(refused).length;
  for (const id of docIds) delete refused[id];
  if (Object.keys(refused).length === before) return;
  try {
    write(refused);
  } catch {
    // As above.
  }
}
