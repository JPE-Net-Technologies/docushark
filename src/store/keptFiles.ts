/**
 * The files of stored copies that went to make room in localStorage (DSK-315,
 * `storageRoom.ts`). The file clean-up counts them as in use until they're
 * forgotten. No imports: the stores that forget them are imported by the code
 * that keeps them.
 */

/** The files of copies that went to make room, by document: `{ [docId]: hash[] }`. */
export const KEPT_FILES_KEY = 'docushark-kept-files';

export function readKeptFiles(): Record<string, string[]> {
  try {
    const kept = JSON.parse(localStorage.getItem(KEPT_FILES_KEY) ?? '{}');
    return kept && typeof kept === 'object' ? kept : {};
  } catch {
    return {};
  }
}

export function writeKeptFiles(kept: Record<string, string[]>): void {
  if (Object.keys(kept).length === 0) localStorage.removeItem(KEPT_FILES_KEY);
  else localStorage.setItem(KEPT_FILES_KEY, JSON.stringify(kept));
}

/** The files a document's copy left behind when it went to make room. */
export function keptFilesOf(docId: string): string[] {
  const files = readKeptFiles()[docId];
  return Array.isArray(files) ? files.filter((file) => typeof file === 'string') : [];
}

/**
 * Forget the files copies left behind: the copy is stored again, its files
 * were sent, or the document has left this device.
 */
export function forgetKeptFiles(docIds: Iterable<string>): void {
  if (localStorage.getItem(KEPT_FILES_KEY) === null) return;
  const kept = readKeptFiles();
  const before = Object.keys(kept).length;
  for (const id of docIds) delete kept[id];
  if (Object.keys(kept).length === before) return;
  try {
    writeKeptFiles(kept);
  } catch {
    // Smaller than before, so room isn't why. The files stay a while longer:
    // nothing is lost.
  }
}
