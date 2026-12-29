import type { BackupValidationResult } from '../../storage/ArchiveTypes';
import { planReplace } from '../../storage/restoreDocuments';
import { MAX_TRASH_ITEMS } from '../../storage/TrashStorage';
import type { ConfirmOptions } from '../confirm/confirmStore';

/** "1 document", "3 documents". */
export const countOf = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a", "a and b", "a, b and c". */
export const listOf = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The question before a backup takes the place of what's on this device: what goes to Trash, and what doesn't come back. */
export function replaceQuestion({ documents, manifest, own }: BackupValidationResult): ConfirmOptions {
  const { changed, missing, dropped, droppedToo } = planReplace(documents);
  const message: string[] = [];
  if (missing > 0) {
    message.push(`${countOf(missing, 'document')} here ${missing === 1 ? 'isn’t in the backup and moves' : 'aren’t in the backup and move'} to Trash.`);
  }
  if (changed > 0) {
    const then = manifest ? ` on ${new Date(manifest.createdAt).toLocaleDateString(undefined, { dateStyle: 'long' })}` : '';
    message.push(
      `${countOf(changed, 'document')} ${changed === 1 ? 'goes back to how it was' : 'go back to how they were'}${then}, and what you have now moves to Trash.`,
    );
  }
  if (dropped > 0) {
    const them = [
      dropped === 1 ? 'the one there longest' : `the ${dropped} there longest`,
      ...(droppedToo > 0 ? [`${droppedToo} of these, edited longest ago,`] : []),
    ];
    message.push(`Trash holds ${MAX_TRASH_ITEMS} documents, so ${listOf(them)} ${dropped + droppedToo === 1 ? 'is' : 'are'} deleted for good.`);
  } else if (droppedToo > 0) {
    message.push(`Trash holds ${MAX_TRASH_ITEMS} documents, so ${droppedToo} of these, edited longest ago, ${droppedToo === 1 ? 'is' : 'are'} deleted for good.`);
  }
  if (message.length === 0) {
    message.push(documents.length === 0 ? 'The backup holds no documents, so yours stay.' : 'The documents you have here stay as they are.');
  }

  const contents = manifest?.contents;
  const replaced = [
    ...(contents?.hasSettings ? ['settings'] : []),
    ...(contents?.hasColorPalette ? ['recent colors'] : []),
    ...(own.styleProfiles > 0 ? ['style profiles'] : []),
    ...(contents && contents.shapeLibraryCount > 0 ? ['shape libraries'] : []),
  ];
  return {
    title: 'Replace what’s on this device?',
    message: message.join(' '),
    details: [
      ...(replaced.length > 0 ? [`Your ${listOf(replaced)} are replaced for good. To be able to go back, export a backup first.`] : []),
      'Workspace documents stay as they are.',
    ].join(' '),
    confirmLabel: 'Replace',
    danger: true,
  };
}
