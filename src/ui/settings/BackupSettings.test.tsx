/**
 * Restoring from Settings → Backup & Restore: a Replace asks first, with what
 * it does to the documents here, and the page says what happened.
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../storage/BackupImportService', () => ({ validateBackup: vi.fn(), restoreBackup: vi.fn() }));
vi.mock('../../storage/BackupExportService', () => ({
  estimateBackupSize: vi.fn(async () => ({ uncompressedBytes: 0 })),
  createAndDownloadBackup: vi.fn(),
  getLastBackupTimestamp: vi.fn(() => null),
}));

import type { BackupValidationResult, RestoreResult } from '../../storage/ArchiveTypes';
import { restoreBackup, validateBackup } from '../../storage/BackupImportService';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useNotificationStore } from '../../store/notificationStore';
import { saveDocumentToStorage, usePersistenceStore } from '../../store/persistenceStore';
import { useTrashStore } from '../../store/trashStore';
import { getDocumentMetadata, type DiagramDocument } from '../../types/Document';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { SettingsModal } from '../SettingsModal';
import { BackupSettings } from './BackupSettings';
import { listOf } from './replaceQuestion';

const doc = (id: string, name: string, more: Partial<DiagramDocument> = {}): DiagramDocument => ({
  id, name, version: 1, createdAt: 1, modifiedAt: 1, pages: {}, pageOrder: [], activePageId: '', blobReferences: [], ...more,
});
function put(...documents: DiagramDocument[]): void {
  documents.forEach(saveDocumentToStorage);
  usePersistenceStore.setState({ documents: Object.fromEntries(documents.map((d) => [d.id, getDocumentMetadata(d)])) });
}

const NOTHING = {
  documentIds: [], blobCount: 0, blobTotalSize: 0, shapeLibraryCount: 0, shapeLibraryItemCount: 0, styleProfileCount: 0,
  hasSettings: false, hasColorPalette: false, hasIconLibrary: false, hasUiPreferences: false, hasIconPresets: false,
};
function holding(documents: DiagramDocument[], contents: object = {}, own = { styleProfiles: 0, icons: 0 }): BackupValidationResult {
  return {
    valid: true, errors: [], warnings: [], conflicts: [], documents, own,
    manifest: {
      version: 1, type: 'docushark-backup', createdAt: new Date(2026, 11, 14, 9).getTime(), appVersion: '1.0.0', checksums: {},
      contents: { ...NOTHING, documentCount: documents.length, ...contents },
    },
  };
}
const DONE: RestoreResult = {
  success: true, trashed: 0, warnings: [], durationMs: 5,
  restored: {
    documents: 0, blobs: 0, settings: false, styleProfiles: 0, colorPalette: false, shapeLibraries: 0, shapeLibraryItems: 0,
    iconLibrary: false, uiPreferences: false, iconPresets: false,
  },
};

const input = () => document.querySelector<HTMLInputElement>('input[type="file"]')!;
async function choose(backup: BackupValidationResult): Promise<File> {
  vi.mocked(validateBackup).mockResolvedValue(backup);
  const file = new File(['x'], 'mine.docushark-backup');
  fireEvent.change(input(), { target: { files: [file] } });
  await screen.findByText(backup.valid ? 'This backup can be restored' : 'This file can’t be restored');
  return file;
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
async function askedToReplace() {
  press(/^Replace Puts/);
  press('Replace…');
  return screen.findByRole('alertdialog');
}

beforeEach(() => {
  localStorage.clear();
  put();
  useDocumentRegistry.setState({ entries: {} });
  useNotificationStore.getState().dismissAll();
  vi.mocked(restoreBackup).mockReset().mockResolvedValue(DONE);
  render(<><BackupSettings /><ConfirmDialogHost /></>);
});
afterEach(() => {
  // An open question waits for its answer, also in the next test.
  const cancel = screen.queryByRole('button', { name: 'Cancel' });
  if (cancel) fireEvent.click(cancel);
  cleanup();
});

describe('Replace', () => {
  it('asks first, and does nothing when the answer is no', async () => {
    put(doc('d1', 'Survey, second season'), doc('d2', 'Made since'), doc('d3', 'Made since too'));
    await choose(holding([doc('d1', 'Survey')], { hasSettings: true, hasColorPalette: true, styleProfileCount: 7, shapeLibraryCount: 1 }, { styleProfiles: 2, icons: 0 }));
    const dialog = await askedToReplace();
    expect(within(dialog).getByRole('heading').textContent).toBe('Replace what’s on this device?');
    expect(dialog.textContent).toContain('2 documents here aren’t in the backup and move to Trash.');
    expect(dialog.textContent).toContain('1 document goes back to how it was on December 14, 2026, and what you have now moves to Trash.');
    expect(dialog.textContent).toContain('Your settings, recent colors, style profiles and shape libraries are replaced for good.');
    expect(dialog.textContent).toContain('Workspace documents stay as they are.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(restoreBackup).not.toHaveBeenCalled();
    // And it can still be done.
    expect(screen.getByRole('button', { name: 'Replace…' })).toBeTruthy();
  });

  it('goes ahead when the answer is yes, and says what it did', async () => {
    put(doc('d2', 'Made since'));
    const file = await choose(holding([doc('d1', 'Survey')]));
    vi.mocked(restoreBackup).mockResolvedValue({ ...DONE, trashed: 1, restored: { ...DONE.restored, documents: 1, blobs: 2, settings: true } });
    const dialog = await askedToReplace();
    expect(dialog.textContent).not.toContain('for good');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }));
    const said = await screen.findByRole('status');
    expect(said.textContent).toBe('Restored 1 document, 2 files and your settings. 1 document moved to Trash.');
    expect(document.activeElement).toBe(said); // the button is gone
    expect(vi.mocked(restoreBackup).mock.calls[0]!.slice(0, 2)).toEqual([file, { mode: 'replace', conflictResolutions: {} }]);
    // The backup is done with: pressing again would restore it again.
    expect(screen.queryByRole('button', { name: 'Replace…' })).toBeNull();
  });

  it('says so when a backup holds no documents, and when none here change', async () => {
    put(doc('d1', 'Survey'));
    await choose(holding([], { hasSettings: true }));
    expect((await askedToReplace()).textContent).toContain('The backup holds no documents, so yours stay.');
    press('Cancel');
    await choose(holding([doc('d1', 'Survey')]));
    press('Replace…');
    expect((await screen.findByRole('alertdialog')).textContent).toContain('The documents you have here stay as they are.');
  });

  it.each([
    [0, 52, 'so 2 of these, edited longest ago, are deleted for good.'],
    [0, 51, 'so 1 of these, edited longest ago, is deleted for good.'],
    [2, 49, 'so the one there longest is deleted for good.'],
    [4, 50, 'so the 4 there longest are deleted for good.'],
    [1, 53, 'so the one there longest and 3 of these, edited longest ago, are deleted for good.'],
  ])('says what Trash has no room for: %i in it, %i to go there', async (there, missing, said) => {
    for (let n = 0; n < there; n++) expect(useTrashStore.getState().trashLocal(doc(`t${n}`, `Old ${n}`))).toBe(true);
    put(...Array.from({ length: missing }, (_, n) => doc(`n${n}`, `Note ${n}`)));
    await choose(holding([doc('d1', 'Survey')]));
    expect((await askedToReplace()).textContent).toContain(`Trash holds 50 documents, ${said}`);
  });

  it('can’t be pressed again while it runs', async () => {
    await choose(holding([doc('d1', 'Survey')]));
    let finish = (_: RestoreResult) => {};
    vi.mocked(restoreBackup).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    press('Merge');
    const running = await screen.findByRole<HTMLButtonElement>('button', { name: 'Restoring…' });
    expect(running.disabled).toBe(true);
    finish(DONE);
    await screen.findByRole('status');
    expect(restoreBackup).toHaveBeenCalledTimes(1);
  });
});

it('of two files chosen one after the other, only the last says what’s in it', async () => {
  const answers: ((backup: BackupValidationResult) => void)[] = [];
  vi.mocked(validateBackup).mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const pick = (name: string) => fireEvent.change(input(), { target: { files: [new File(['x'], name)] } });
  pick('large.docushark-backup');
  pick('small.docushark-backup');
  await act(async () => answers[1]!(holding([doc('d1', 'Survey')])));
  expect(screen.getByText('This backup can be restored')).toBeTruthy();
  await act(async () => answers[0]!({ ...holding([]), valid: false, errors: ['Damaged'] }));
  expect(screen.getByText('This backup can be restored')).toBeTruthy();
  expect(screen.getByText('small.docushark-backup')).toBeTruthy();
});

it.each([
  [{ ...DONE, restored: { ...DONE.restored, colorPalette: true, iconLibrary: true } }, 'status', 'Restored your icons and your recent colors.'],
  [{ ...DONE, restored: { ...DONE.restored, documents: 1 }, warnings: ['“Tides” couldn’t be restored.'] }, 'status', 'Restored 1 document.'],
  [{ ...DONE, warnings: ['“Survey” couldn’t be restored.'] }, 'alert', 'Nothing was restored.'],
  [{ ...DONE, success: false, warnings: ['Damaged'] }, 'alert', 'Nothing was restored.'],
  [{ ...DONE, success: false }, 'alert', 'Nothing was restored.'],
  [DONE, 'status', 'Everything in this backup was here already.'],
])('says what a restore did, whatever it was: %#', async (result, role, said) => {
  await choose(holding([doc('d1', 'Survey')]));
  vi.mocked(restoreBackup).mockResolvedValue(result);
  press('Merge');
  const box = await screen.findByRole(role);
  expect(box.textContent).toContain(said);
  expect(box.className).toBe(`backup-result backup-result-${role === 'alert' ? 'error' : 'success'}`);
  if (result !== DONE) expect(document.body.textContent).not.toContain('was here already');
});

it.each([
  [{ ...DONE, restored: { ...DONE.restored, documents: 2 } }, 'success', 'Backup restored', 'Restored 2 documents.'],
  [{ ...DONE, restored: { ...DONE.restored, documents: 1 }, warnings: ['“Tides” couldn’t be restored.'] }, 'warning', 'Not everything was restored', 'Restored 1 document. “Tides” couldn’t be restored.'],
  [{ ...DONE, trashed: 1, warnings: ['“Survey” couldn’t be restored.'] }, 'warning', 'Backup not restored', 'Nothing was restored. 1 document moved to Trash. “Survey” couldn’t be restored.'],
  [new Error('This device ran out of memory'), 'error', 'Backup not restored', 'This device ran out of memory'],
])('says how it went when Settings was closed meanwhile: %#', async (outcome, severity, title, message) => {
  await choose(holding([doc('d1', 'Survey')]));
  let finish = () => {};
  vi.mocked(restoreBackup).mockImplementation(
    () => new Promise((resolve, reject) => (finish = () => (outcome instanceof Error ? reject(outcome) : resolve(outcome)))),
  );
  press('Merge');
  await screen.findByRole('button', { name: 'Restoring…' });
  cleanup();
  await act(async () => finish());
  expect(useNotificationStore.getState().notifications.map((n) => [n.severity, n.title, n.message])).toEqual([[severity, title, message]]);
});

describe('Settings opened again', () => {
  const settle = () => act(async () => {});
  /** A restore that runs until it's told to finish. */
  async function running() {
    await choose(holding([doc('d1', 'Survey')]));
    let finish = (_: RestoreResult) => {};
    vi.mocked(restoreBackup).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    press('Merge');
    await screen.findByRole('button', { name: 'Restoring…' });
    const report = vi.mocked(restoreBackup).mock.calls[0]![2]!;
    act(() => report({ phase: 'restoring-blobs', current: 3, total: 10, detail: 'File 3 of 10' }));
    return (result: RestoreResult) => act(async () => finish(result));
  }

  it('while it runs shows how it goes, and then what it did, once', async () => {
    const finish = await running();
    cleanup();
    await settle();
    render(<BackupSettings />);
    expect(screen.getByText('File 3 of 10')).toBeTruthy();
    await finish({ ...DONE, restored: { ...DONE.restored, documents: 2 } });
    expect(screen.queryByText('File 3 of 10')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Restored 2 documents.');
    expect(useNotificationStore.getState().notifications).toEqual([]);
    cleanup();
    await settle();
    render(<BackupSettings />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('lists everything that stayed out, which the message only points to', async () => {
    const finish = await running();
    cleanup();
    await finish({ ...DONE, warnings: Array.from({ length: 60 }, (_, n) => `“Survey ${n}” couldn’t be restored.`) });
    expect(useNotificationStore.getState().notifications.map(({ message }) => message)).toEqual([
      'Nothing was restored. Settings → Backup & Restore lists what wasn’t, and why.',
    ]);
    // As in development, where React opens each page twice.
    render(<StrictMode><BackupSettings /></StrictMode>);
    await settle();
    expect(screen.getAllByRole('listitem')).toHaveLength(60);
  });

  it('on its first tab, still has that list on this one', async () => {
    cleanup();
    const settings = (isOpen: boolean) => <SettingsModal isOpen={isOpen} onClose={() => {}} />;
    const { rerender } = render(settings(true));
    press('Backup & Restore');
    const finish = await running();
    rerender(settings(false));
    await finish({ ...DONE, warnings: ['“Survey” couldn’t be restored.'] });
    rerender(settings(true));
    await settle();
    expect(screen.queryByText('“Survey” couldn’t be restored.')).toBeNull();
    press('Backup & Restore');
    expect(screen.getByText('“Survey” couldn’t be restored.')).toBeTruthy();
  });

  it('or left open: another file chosen while it runs stays chosen', async () => {
    const finish = await running();
    fireEvent.change(input(), { target: { files: [new File(['x'], 'next.docushark-backup')] } });
    await settle();
    await finish(DONE);
    expect(screen.getByText('next.docushark-backup')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Merge' }).disabled).toBe(false);
  });
});

it('Merge adds without asking, and lists everything that didn’t work', async () => {
  await choose(holding([doc('d1', 'Survey')]));
  vi.mocked(restoreBackup).mockResolvedValue({ ...DONE, warnings: ['“Survey” couldn’t be restored.', 'A file couldn’t be restored.'] });
  press('Merge');
  const said = await screen.findByRole('alert');
  expect(within(said).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['“Survey” couldn’t be restored.', 'A file couldn’t be restored.']);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(vi.mocked(restoreBackup).mock.calls[0]![1].mode).toBe('merge');
});

it('says how its workspace documents fare, also after signing in to the workspace', async () => {
  const shared = doc('w1', 'Shared plan', { isRelayDocument: true });
  await choose(holding([shared, doc('w2', 'Another', { isRelayDocument: true }), doc('d1', 'Survey')]));
  expect(screen.getByText(/^2 documents in it came from a workspace that isn’t open here, and come back as personal copies\./)).toBeTruthy();
  fireEvent.click(document.body);
  await waitFor(() => {
    useDocumentRegistry.getState().registerRemote(getDocumentMetadata(shared), 'relay.test', 'owner');
    expect(screen.getByText(/^1 document in it is in your workspace already, and stays as it is\.$/)).toBeTruthy();
  });
  expect(screen.getByText(/^1 document in it came from a workspace that isn’t open here, and comes back as a personal copy\./)).toBeTruthy();
});

it('lists what the backup holds of yours, and nothing it holds none of', async () => {
  const rows = () => [...document.querySelectorAll('.backup-validation-item')].map((el) => el.textContent).slice(0, -1);
  // The manifest counts the five built-in style profiles, and says that icons were included, not that there are any.
  await choose(holding([doc('d1', 'Survey')], { styleProfileCount: 5, hasIconLibrary: true }));
  expect(rows()).toEqual(['1 document']);
  expect((await askedToReplace()).textContent).not.toContain('style profiles');
  press('Cancel');
  await choose(holding([], { blobCount: 2, blobTotalSize: 2048, shapeLibraryCount: 1, shapeLibraryItemCount: 3, hasSettings: true }, { styleProfiles: 1, icons: 4 }));
  expect(rows()).toEqual(['0 documents', '2 files (2.0 KB)', '1 style profile', '1 shape library, 3 shapes', 'Settings', '4 icons']);
});

it('a failure says so, and the backup stays chosen', async () => {
  await choose(holding([doc('d1', 'Survey')]));
  vi.mocked(restoreBackup).mockResolvedValue({ ...DONE, success: false, warnings: ['Checksum verification failed for: documents/d1.json'] });
  press('Merge');
  expect((await screen.findByRole('alert')).textContent).toBe('Nothing was restored.Checksum verification failed for: documents/d1.json');
  expect(screen.getByRole('button', { name: 'Merge' })).toBeTruthy();
  // Another one is another matter.
  await choose(holding([]));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('the same file can be chosen again, and by keyboard', async () => {
  // A browser reports a choice only when it changes the field.
  const emptied = vi.spyOn(input(), 'value', 'set');
  await choose(holding([doc('d1', 'Survey')]));
  expect(emptied).toHaveBeenCalledWith('');
  emptied.mockRestore();
  const zone = screen.getByRole('button', { name: /mine\.docushark-backup/ });
  const opened = vi.spyOn(input(), 'click').mockImplementation(() => {});
  fireEvent.click(zone);
  expect(opened).toHaveBeenCalledTimes(1);
});

it('lists read as a sentence', () => {
  expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(listOf)).toEqual(['', 'a', 'a and b', 'a, b and c']);
});
