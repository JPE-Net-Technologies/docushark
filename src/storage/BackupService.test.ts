/**
 * Tests for BackupExportService and BackupImportService.
 *
 * Tests the full backup export → validate → import round-trip,
 * selective export, and merge/replace restore modes.
 */

/// <reference types="vitest/globals" />

import { computeChecksum, createArchiveZip, decodeJSON, encodeJSON, readArchiveZip, validateManifest } from './ArchiveUtils';
import type { ArchiveManifest, ArchiveProgress, BackupOptions } from './ArchiveTypes';
import { DEFAULT_BACKUP_OPTIONS } from './ArchiveTypes';
import { createBackup, getLastBackupTimestamp } from './BackupExportService';
import { validateBackup, restoreBackup } from './BackupImportService';
import { planReplace, workspaceDocumentsIn } from './restoreDocuments';
import { getStoredTrashDocument, getTrashItems, MAX_TRASH_ITEMS } from './TrashStorage';
import type { DiagramDocument } from '../types/Document';
import { STORAGE_KEYS, getDocumentMetadata } from '../types/Document';
import { usePersistenceStore, loadDocumentFromStorage, saveDocumentToStorage } from '../store/persistenceStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useTrashStore } from '../store/trashStore';
import { usePageStore } from '../store/pageStore';
import { useIconLibraryStore } from '../store/iconLibraryStore';
import { useIconPresetStore } from '../store/iconPresetStore';
import { useCustomShapeLibraryStore } from '../store/customShapeLibraryStore';
import { useColorPaletteStore } from '../store/colorPaletteStore';
import { useStyleProfileStore } from '../store/styleProfileStore';
import { useSettingsStore } from '../store/settingsStore';

// ---------------------------------------------------------------------------
// Mock blobStorage (IndexedDB not available in jsdom)
// ---------------------------------------------------------------------------

const mockBlobStore = new Map<string, { data: Uint8Array; type: string; name: string; usageCount: number }>();
const mockShapeItems = new Map<string, unknown>();

function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
}

vi.mock('./BlobStorage', () => ({
  blobStorage: {
    getStorageStats: vi.fn(async () => ({
      blobCount: mockBlobStore.size,
      totalSize: Array.from(mockBlobStore.values()).reduce((sum, b) => sum + b.data.byteLength, 0),
    })),
    listAllBlobs: vi.fn(async () =>
      Array.from(mockBlobStore.entries()).map(([id, { data, ...b }]) => ({ id, size: data.byteLength, createdAt: 0, ...b }))
    ),
    loadBlob: vi.fn(async (id: string) => {
      const b = mockBlobStore.get(id);
      // As the browser's own Blob, which jsdom's isn't.
      return b ? { arrayBuffer: async () => b.data.slice().buffer } : null;
    }),
    // By its content's hash, as the real one does. The tests' files are named by it.
    saveBlob: vi.fn(async (blob: Blob, name: string) => {
      const data = await bytesOf(blob);
      const id = `hash-of-${new TextDecoder().decode(data)}`;
      mockBlobStore.set(id, { data, type: blob.type, name, usageCount: 1 });
      return id;
    }),
    getBlobMetadata: vi.fn(async (id: string) => {
      const b = mockBlobStore.get(id);
      return b ? { id, type: b.type, name: b.name, size: b.data.byteLength, usageCount: b.usageCount, createdAt: 0 } : null;
    }),
    incrementUsageCount: vi.fn(async () => {}),
    deleteBlob: vi.fn(async (id: string) => {
      mockBlobStore.delete(id);
    }),
    listAllShapeItems: vi.fn(async () => Array.from(mockShapeItems.values())),
    deleteShapeItem: vi.fn(async (id: string) => {
      mockShapeItems.delete(id);
    }),
    saveShapeItem: vi.fn(async (item: unknown) => {
      const typed = item as { id: string };
      mockShapeItems.set(typed.id, item);
    }),
  },
}));

// ---------------------------------------------------------------------------
// Helper to convert Blob to Uint8Array (jsdom Blob lacks arrayBuffer())
// ---------------------------------------------------------------------------

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function createTestDocument(id: string, name: string): DiagramDocument {
  const now = Date.now();
  return {
    id,
    name,
    version: 1,
    createdAt: now,
    modifiedAt: now,
    pages: {
      'page-1': {
        id: 'page-1',
        name: 'Page 1',
        shapes: {},
        shapeOrder: [],
        createdAt: now,
        modifiedAt: now,
      },
    },
    pageOrder: ['page-1'],
    activePageId: 'page-1',
    blobReferences: [],
  };
}

function seedTestDocument(id: string, name: string): void {
  const doc = createTestDocument(id, name);
  saveDocumentToStorage(doc);
  const metadata = getDocumentMetadata(doc);
  usePersistenceStore.setState((state) => ({
    documents: { ...state.documents, [id]: metadata },
  }));
}

function clearAllTestData(): void {
  const docs = usePersistenceStore.getState().documents;
  for (const docId of Object.keys(docs)) {
    localStorage.removeItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}${docId}`);
  }
  usePersistenceStore.setState({ documents: {}, currentDocumentId: null });
  for (const { id } of getTrashItems()) localStorage.removeItem(`docushark-trash-doc-${id}`);
  localStorage.removeItem('docushark-trash');
  useDocumentRegistry.setState({ entries: {} });
  useIconLibraryStore.setState({ customIcons: [] });
  useIconPresetStore.setState({ customPresets: [] });
  useCustomShapeLibraryStore.setState({ libraries: [], itemsCache: {}, isInitialized: false });
  useStyleProfileStore.setState({ profiles: [] });
  localStorage.removeItem('docushark-last-backup');
  mockBlobStore.clear();
  mockShapeItems.clear();
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  clearAllTestData();
});

afterEach(() => {
  clearAllTestData();
});

// ---------------------------------------------------------------------------
// BackupExportService tests
// ---------------------------------------------------------------------------

describe('BackupExportService', () => {
  describe('createBackup', () => {
    it('creates a valid ZIP with manifest', async () => {
      seedTestDocument('doc-1', 'Test Doc');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      expect(blob.size).toBeGreaterThan(0);

      const data = await blobToUint8Array(blob);
      const entries = readArchiveZip(data);

      const manifestEntry = entries.find((e) => e.path === 'manifest.json');
      expect(manifestEntry).toBeDefined();

      const manifest = validateManifest(decodeJSON(manifestEntry!.data));
      expect(manifest.version).toBe(1);
      expect(manifest.type).toBe('docushark-backup');
      expect(manifest.contents.documentCount).toBe(1);
      expect(manifest.contents.documentIds).toContain('doc-1');
    });

    it('includes documents as JSON files', async () => {
      seedTestDocument('doc-a', 'Alpha');
      seedTestDocument('doc-b', 'Beta');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const docEntries = entries.filter((e) => e.path.startsWith('documents/'));
      expect(docEntries).toHaveLength(2);

      const docA = docEntries.find((e) => e.path === 'documents/doc-a.json');
      expect(docA).toBeDefined();
      const parsed = decodeJSON<DiagramDocument>(docA!.data);
      expect(parsed.name).toBe('Alpha');
    });

    it('backs up every setting that is saved, so a restore loses none', async () => {
      const entries = readArchiveZip(await blobToUint8Array(await createBackup(DEFAULT_BACKUP_OPTIONS)));
      const settings = decodeJSON<object>(entries.find((e) => e.path === 'settings.json')!.data);
      const saved = useSettingsStore.persist.getOptions().partialize!(useSettingsStore.getState()) as object;
      expect(Object.keys(settings).sort()).toEqual(Object.keys(saved).sort());
    });

    it('includes settings JSON', async () => {
      useSettingsStore.setState({ gridOpacity: 42 });

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const settingsEntry = entries.find((e) => e.path === 'settings.json');
      expect(settingsEntry).toBeDefined();
      const settings = decodeJSON<Record<string, unknown>>(settingsEntry!.data);
      expect(settings['gridOpacity']).toBe(42);
    });

    it('includes style profiles', async () => {
      useStyleProfileStore.setState({
        profiles: [
          {
            id: 'prof-1',
            name: 'My Profile',
            properties: { fill: '#ff0000', stroke: '#000', strokeWidth: 2, opacity: 1 },
            createdAt: Date.now(),
            favorite: false,
            scope: 'local' as const,
          },
        ],
      });

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const profilesEntry = entries.find((e) => e.path === 'style-profiles.json');
      expect(profilesEntry).toBeDefined();

      const manifest = validateManifest(
        decodeJSON(entries.find((e) => e.path === 'manifest.json')!.data)
      );
      expect(manifest.contents.styleProfileCount).toBe(1);
    });

    it('records last backup timestamp', async () => {
      expect(getLastBackupTimestamp()).toBeNull();

      await createBackup(DEFAULT_BACKUP_OPTIONS);

      const ts = getLastBackupTimestamp();
      expect(ts).not.toBeNull();
      expect(ts!).toBeGreaterThan(Date.now() - 5000);
    });

    it('reports progress', async () => {
      seedTestDocument('doc-progress', 'Progress Test');

      const phases: string[] = [];
      await createBackup(DEFAULT_BACKUP_OPTIONS, (p: ArchiveProgress) => {
        phases.push(p.phase);
      });

      expect(phases).toContain('collecting');
      expect(phases).toContain('compressing');
      expect(phases).toContain('done');
    });
  });

  describe('selective export', () => {
    it('excludes documents when not selected', async () => {
      seedTestDocument('doc-skip', 'Skipped');

      const opts: BackupOptions = {
        ...DEFAULT_BACKUP_OPTIONS,
        includeDocuments: false,
      };
      const blob = await createBackup(opts);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const docEntries = entries.filter((e) => e.path.startsWith('documents/'));
      expect(docEntries).toHaveLength(0);

      const manifest = validateManifest(
        decodeJSON(entries.find((e) => e.path === 'manifest.json')!.data)
      );
      expect(manifest.contents.documentCount).toBe(0);
    });

    it('excludes settings when not selected', async () => {
      const opts: BackupOptions = {
        ...DEFAULT_BACKUP_OPTIONS,
        includeSettings: false,
      };
      const blob = await createBackup(opts);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const settingsEntry = entries.find((e) => e.path === 'settings.json');
      expect(settingsEntry).toBeUndefined();
    });

    it('creates a minimal backup with only settings', async () => {
      seedTestDocument('doc-not-included', 'Not Included');

      const opts: BackupOptions = {
        includeDocuments: false,
        includeBlobs: false,
        includeSettings: true,
        includeStyleProfiles: false,
        includeColorPalette: false,
        includeShapeLibraries: false,
        includeIconLibrary: false,
        includeUiPreferences: false,
        includeIconPresets: false,
      };

      const blob = await createBackup(opts);
      const entries = readArchiveZip(await blobToUint8Array(blob));

      const paths = entries.map((e) => e.path);
      expect(paths).toContain('manifest.json');
      expect(paths).toContain('settings.json');
      expect(paths.filter((p) => p.startsWith('documents/'))).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// BackupImportService tests
// ---------------------------------------------------------------------------

describe('BackupImportService', () => {
  describe('validateBackup', () => {
    it('validates a valid backup file', async () => {
      seedTestDocument('doc-val', 'Validation Test');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });

      clearAllTestData();

      const result = await validateBackup(file);
      expect(result.valid).toBe(true);
      expect(result.manifest).not.toBeNull();
      expect(result.manifest!.contents.documentCount).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(result.conflicts).toHaveLength(0);
    });

    it('detects document conflicts: here, and different', async () => {
      seedTestDocument('doc-conflict', 'Original');
      seedTestDocument('doc-as-it-was', 'Unchanged');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });
      seedTestDocument('doc-conflict', 'Original, edited');

      const result = await validateBackup(file);
      expect(result.conflicts).toHaveLength(1);
      expect(result.valid).toBe(true);
      expect(result.conflicts.length).toBeGreaterThan(0);
      expect(result.conflicts[0]!.type).toBe('document');
      expect(result.conflicts[0]!.id).toBe('doc:doc-conflict');
    });

    it('rejects invalid ZIP data', async () => {
      const file = new File(['not a zip file'], 'bad.docushark-backup');
      const result = await validateBackup(file);
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('restoreBackup', () => {
    it('restores documents in replace mode', async () => {
      seedTestDocument('doc-r1', 'Doc R1');
      seedTestDocument('doc-r2', 'Doc R2');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });

      clearAllTestData();
      expect(Object.keys(usePersistenceStore.getState().documents)).toHaveLength(0);

      const result = await restoreBackup(file, {
        mode: 'replace',
        conflictResolutions: {},
      });

      expect(result.success).toBe(true);
      expect(result.restored.documents).toBe(2);
      expect(result.restored.settings).toBe(true);

      const docs = usePersistenceStore.getState().documents;
      expect(Object.keys(docs)).toHaveLength(2);
      expect(docs['doc-r1']).toBeDefined();
      expect(docs['doc-r2']).toBeDefined();
    });

    it('merges documents without conflicts', async () => {
      seedTestDocument('doc-existing', 'Existing Doc');

      clearAllTestData();
      seedTestDocument('doc-new', 'New Doc');
      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });

      clearAllTestData();
      seedTestDocument('doc-existing', 'Existing Doc');

      const result = await restoreBackup(file, {
        mode: 'merge',
        conflictResolutions: {},
      });

      expect(result.success).toBe(true);
      expect(result.restored.documents).toBe(1);

      const docs = usePersistenceStore.getState().documents;
      expect(docs['doc-existing']).toBeDefined();
      expect(docs['doc-new']).toBeDefined();
    });

    it('respects conflict resolution: keep-existing', async () => {
      seedTestDocument('doc-dup', 'Original Version');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });

      const modDoc = createTestDocument('doc-dup', 'Modified Version');
      saveDocumentToStorage(modDoc);

      const result = await restoreBackup(file, {
        mode: 'merge',
        conflictResolutions: { 'doc:doc-dup': 'keep-existing' },
      });

      expect(result.success).toBe(true);
      const stored = JSON.parse(localStorage.getItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}doc-dup`) ?? '{}');
      expect(stored.name).toBe('Modified Version');
    });

    it('reports progress during restore', async () => {
      seedTestDocument('doc-p', 'Progress');

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });
      clearAllTestData();

      const phases: string[] = [];
      await restoreBackup(
        file,
        { mode: 'replace', conflictResolutions: {} },
        (p) => { phases.push(p.phase); }
      );

      expect(phases).toContain('reading');
      expect(phases).toContain('validating');
      expect(phases).toContain('done');
    });

    it('restores settings', async () => {
      useSettingsStore.setState({ gridOpacity: 77 });

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'test.docushark-backup', { type: 'application/zip' });

      useSettingsStore.setState({ gridOpacity: 50 });

      clearAllTestData();
      await restoreBackup(file, {
        mode: 'replace',
        conflictResolutions: {},
      });

      expect(useSettingsStore.getState().gridOpacity).toBe(77);
    });
  });

  describe('what a restore leaves alone, and what it moves to Trash', () => {
    /** Save what's here now, as the file somebody would choose. */
    async function backup(options: Partial<BackupOptions> = {}): Promise<File> {
      const blob = await createBackup({ ...DEFAULT_BACKUP_OPTIONS, ...options });
      return new File([blob], 'mine.docushark-backup', { type: 'application/zip' });
    }
    const replace = (file: File) => restoreBackup(file, { mode: 'replace', conflictResolutions: {} });
    const merge = (file: File, conflictResolutions = {}) => restoreBackup(file, { mode: 'merge', conflictResolutions });
    const nameHere = (id: string) => loadDocumentFromStorage(id)?.name;
    const inTrash = () => getTrashItems().map(({ name }) => name).sort();
    const listed = () => Object.values(usePersistenceStore.getState().documents).map(({ name }) => name).sort();

    /** A document of a workspace: the workspace's list has it, or only this device's copy says so. */
    function seedWorkspaceDocument(id: string, name: string, { known = true } = {}): void {
      const doc = { ...createTestDocument(id, name), isRelayDocument: true, serverVersion: 3 } as DiagramDocument;
      saveDocumentToStorage(doc);
      usePersistenceStore.setState((s) => ({ documents: { ...s.documents, [id]: getDocumentMetadata(doc) } }));
      if (known) useDocumentRegistry.getState().registerRemote(getDocumentMetadata(doc), 'relay.test', 'owner');
    }
    /** As if this were another device: nothing here, and in no workspace. */
    const elsewhere = () => clearAllTestData();

    it('replace: a changed document goes back, and what was here goes to Trash beside it', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d1', 'Survey, second season');

      const result = await replace(file);

      expect(nameHere('d1')).toBe('Survey');
      expect(result).toMatchObject({ success: true, trashed: 1, warnings: [] });
      expect(inTrash()).toEqual(['Survey, second season']);
      // Taken out of Trash again, it doesn't go over the restored one.
      const { id } = getTrashItems()[0]!;
      expect(id).not.toBe('d1');
      expect(await useTrashStore.getState().restore(id)).toBe(true);
      expect(listed()).toEqual(['Survey', 'Survey, second season']);
    });

    it('replace: a document that isn’t in the backup goes to Trash, one that is unchanged doesn’t', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d2', 'Made since');

      const result = await replace(file);

      expect(listed()).toEqual(['Survey']);
      expect(inTrash()).toEqual(['Made since']);
      expect(result).toMatchObject({ trashed: 1, restored: { documents: 0 } });
      expect(getStoredTrashDocument('d2')?.name).toBe('Made since');
    });

    it('replace: a backup without documents leaves them, and every file', async () => {
      seedTestDocument('d1', 'Survey');
      mockBlobStore.set('hash-of-map', { data: new TextEncoder().encode('map'), type: 'image/png', name: 'map.png', usageCount: 1 });
      const file = await backup({ includeDocuments: false, includeBlobs: false });
      seedTestDocument('d2', 'Made since');
      useSettingsStore.setState({ gridOpacity: 31 });

      expect(planReplace((await validateBackup(file)).documents)).toEqual({ changed: 0, missing: 0, overflow: 0 });
      await replace(file);

      expect(listed()).toEqual(['Made since', 'Survey']);
      expect(inTrash()).toEqual([]);
      expect([...mockBlobStore.keys()]).toEqual(['hash-of-map']);
    });

    it('replace: files stay, also those the backup doesn’t have', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      mockBlobStore.set('hash-of-new', { data: new TextEncoder().encode('new'), type: 'image/png', name: 'new.png', usageCount: 1 });
      await replace(file);
      expect(mockBlobStore.has('hash-of-new')).toBe(true);
    });

    for (const [how, known] of [['listed by its workspace', true], ['known only by this device’s copy (signed out)', false]] as const) {
      it(`neither mode touches a workspace document ${how}`, async () => {
        seedWorkspaceDocument('w1', 'Shared plan, as it was', { known });
        const file = await backup();
        seedWorkspaceDocument('w1', 'Shared plan, with unsent changes', { known });
        seedWorkspaceDocument('w2', 'Shared since', { known });
        const before = JSON.stringify([loadDocumentFromStorage('w1'), loadDocumentFromStorage('w2'), useDocumentRegistry.getState().entries]);

        const validation = await validateBackup(file);
        expect(validation.conflicts).toEqual([]);
        expect(workspaceDocumentsIn(validation.documents)).toEqual({ here: 1, copies: 0 });
        expect(planReplace(validation.documents)).toEqual({ changed: 0, missing: 0, overflow: 0 });
        await merge(file, { 'doc:w1': 'replace' });
        await replace(file);

        expect(JSON.stringify([loadDocumentFromStorage('w1'), loadDocumentFromStorage('w2'), useDocumentRegistry.getState().entries])).toBe(before);
        expect(inTrash()).toEqual([]);
      });
    }

    it('a workspace document that no workspace here has comes back as a personal copy, under an id of its own', async () => {
      seedWorkspaceDocument('w1', 'Shared plan');
      const file = await backup();
      elsewhere();

      expect(workspaceDocumentsIn((await validateBackup(file)).documents)).toEqual({ here: 0, copies: 1 });
      await replace(file);

      const copy = Object.values(usePersistenceStore.getState().documents)[0]!;
      expect(copy).toMatchObject({ name: 'Shared plan' });
      expect(copy.id).not.toBe('w1');
      const stored = loadDocumentFromStorage(copy.id)!;
      expect(stored.isRelayDocument).toBe(false);
      expect(stored).not.toHaveProperty('serverVersion');
      expect(useDocumentRegistry.getState().getRecord(copy.id)?.type).toBe('local');
      // Restored once more, the first copy makes way for the second.
      await replace(file);
      expect(listed()).toEqual(['Shared plan']);
      expect(inTrash()).toEqual(['Shared plan']);
    });

    it('a document that can’t be stored costs nothing: the one here stays, and so do the others', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d1', 'Survey, second season');
      seedTestDocument('d2', 'Made since');
      const { adoptDocument } = usePersistenceStore.getState();
      usePersistenceStore.setState({ adoptDocument: () => { throw new Error('Failed to save document. Storage may be full.'); } });
      const result = await replace(file);
      usePersistenceStore.setState({ adoptDocument });

      expect(listed()).toEqual(['Made since', 'Survey, second season']);
      expect(nameHere('d1')).toBe('Survey, second season');
      expect(inTrash()).toEqual([]);
      expect(result.trashed).toBe(0);
      expect(result.warnings).toEqual([
        '“Survey” couldn’t be restored. This device’s storage may be full.',
        'So the documents that aren’t in the backup were left where they are.',
      ]);
    });

    it('with no room in Trash, nothing is overwritten or removed', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d1', 'Survey, second season');
      const { trashLocal } = useTrashStore.getState();
      useTrashStore.setState({ trashLocal: () => false });
      const changed = await replace(file);
      expect(nameHere('d1')).toBe('Survey, second season');
      expect(changed.warnings).toEqual(['“Survey” stays as it is: Trash has no room for the version you have now.']);

      // The other way round: nothing to put back, and one that would go.
      seedTestDocument('d1', 'Survey');
      const again = await backup();
      seedTestDocument('d2', 'Made since');
      const missing = await replace(again);
      useTrashStore.setState({ trashLocal });
      expect(listed()).toEqual(['Made since', 'Survey']);
      expect(missing.warnings).toEqual(['“Made since” is still here: Trash has no room for it.']);
    });

    it('says how many documents Trash has no room for, and keeps the ones edited last', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      for (let n = 0; n < MAX_TRASH_ITEMS + 2; n++) {
        const doc = { ...createTestDocument(`n${n}`, `Note ${n}`), modifiedAt: 1000 + n };
        saveDocumentToStorage(doc);
        usePersistenceStore.setState((s) => ({ documents: { ...s.documents, [doc.id]: getDocumentMetadata(doc) } }));
      }
      expect(planReplace((await validateBackup(file)).documents)).toEqual({ changed: 0, missing: MAX_TRASH_ITEMS + 2, overflow: 2 });
      await replace(file);
      expect(getTrashItems()).toHaveLength(MAX_TRASH_ITEMS);
      expect(inTrash()).not.toContain('Note 0');
      expect(inTrash()).not.toContain('Note 1');
      expect(inTrash()).toContain('Note 2');
    });

    it('merge: replacing one keeps the version here in Trash; keeping both, or nothing said, changes neither', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d1', 'Survey, second season');
      seedTestDocument('d2', 'Made since');

      await merge(file);
      expect(listed()).toEqual(['Made since', 'Survey, second season']);
      await merge(file, { 'doc:d1': 'keep-both' });
      expect(listed()).toEqual(['Made since', 'Survey (restored)', 'Survey, second season']);
      expect(inTrash()).toEqual([]);
      const result = await merge(file, { 'doc:d1': 'replace' });
      expect(listed()).toEqual(['Made since', 'Survey', 'Survey (restored)']);
      expect(inTrash()).toEqual(['Survey, second season']);
      expect(result.trashed).toBe(1);
    });

    it('a document in Trash that a backup brings back isn’t overwritten by restoring it from there', async () => {
      seedTestDocument('d1', 'Survey');
      const file = await backup();
      seedTestDocument('d1', 'Survey, second season');
      expect(usePersistenceStore.getState().deleteDocument('d1')).toBe(true);
      await merge(file);
      expect(await useTrashStore.getState().restore('d1')).toBe(true);
      expect(nameHere('d1')).toBe('Survey');
      expect(listed()).toEqual(['Survey', 'Survey, second season']);
    });

    describe('the open document', () => {
      const pageNames = () => Object.values(usePageStore.getState().pages).map(({ name }) => name);
      const renamePage = (name: string) => usePageStore.getState().renamePage(usePageStore.getState().activePageId!, name);

      function openWithEdits(id: string): void {
        expect(usePersistenceStore.getState().loadDocument(id)).toBe(true);
        renamePage('Edited since');
        usePersistenceStore.getState().saveDocument();
      }

      it('that goes back shows the restored version, and the next save keeps it', async () => {
        seedTestDocument('d1', 'Survey');
        const file = await backup();
        openWithEdits('d1');
        expect(pageNames()).toEqual(['Edited since']);

        await replace(file);

        expect(usePersistenceStore.getState().currentDocumentId).toBe('d1');
        expect(pageNames()).toEqual(['Page 1']);
        usePersistenceStore.getState().saveDocument();
        expect(Object.values(loadDocumentFromStorage('d1')!.pages).map(({ name }) => name)).toEqual(['Page 1']);
        const { id } = getTrashItems()[0]!;
        expect(Object.values(getStoredTrashDocument(id)!.pages).map(({ name }) => name)).toEqual(['Edited since']);
      });

      it('that isn’t in the backup goes to Trash, and a new one is open', async () => {
        seedTestDocument('d1', 'Survey');
        const file = await backup();
        seedTestDocument('d2', 'Made since');
        openWithEdits('d2');

        await replace(file);

        expect(usePersistenceStore.getState().currentDocumentId).toBeNull();
        expect(listed()).toEqual(['Survey']);
        expect(Object.values(getStoredTrashDocument('d2')!.pages).map(({ name }) => name)).toEqual(['Edited since']);
      });

      it('that this version can’t show afterwards doesn’t stay open: saving would write over it', async () => {
        const newer = { ...createTestDocument('d1', 'From a newer DocuShark'), version: 9999 };
        saveDocumentToStorage(newer);
        usePersistenceStore.setState({ documents: { d1: getDocumentMetadata(newer) } });
        const file = await backup();
        seedTestDocument('d1', 'Survey');
        openWithEdits('d1');

        await replace(file);

        expect(usePersistenceStore.getState().currentDocumentId).toBeNull();
        expect(nameHere('d1')).toBe('From a newer DocuShark');
      });
    });

    it('files come back with their names and types', async () => {
      const add = (text: string, type: string, name: string) =>
        mockBlobStore.set(`hash-of-${text}`, { data: new TextEncoder().encode(text), type, name, usageCount: 1 });
      add('<svg/>', 'image/svg+xml', 'harbour.svg');
      add('a,b', 'text/csv', 'tides.csv');
      const file = await backup({ includeDocuments: false });
      mockBlobStore.clear();

      const result = await replace(file);

      expect(result.restored.blobs).toBe(2);
      expect(mockBlobStore.get('hash-of-<svg/>')).toMatchObject({ type: 'image/svg+xml', name: 'harbour.svg' });
      expect(mockBlobStore.get('hash-of-a,b')).toMatchObject({ type: 'text/csv', name: 'tides.csv' });
      // Here already, they aren't stored twice.
      expect((await replace(file)).restored.blobs).toBe(0);
    });

    it('style profiles, shape libraries, icons and presets: replace changes only what the backup has, merge only adds', async () => {
      const profile = (id: string) => ({ id, name: id, properties: {}, createdAt: 1, favorite: false, scope: 'local' as const }) as never;
      const library = (id: string) => ({ id, name: id, createdAt: 1, modifiedAt: 1, itemCount: 1 }) as never;
      const icon = (id: string) => ({ id, name: id, type: 'custom', category: 'custom', blobId: id }) as never;
      const preset = (id: string) => ({ id, name: id }) as never;
      const put = (...ids: string[]) => {
        useStyleProfileStore.setState({ profiles: ids.map(profile) });
        useCustomShapeLibraryStore.setState({ libraries: ids.map(library) });
        useIconLibraryStore.setState({ customIcons: ids.map(icon) });
        useIconPresetStore.setState({ customPresets: ids.map(preset) });
        mockShapeItems.clear();
        for (const id of ids) mockShapeItems.set(`shape-${id}`, { id: `shape-${id}`, libraryId: id, name: id });
      };
      const ids = (list: { id: string }[]) => list.map(({ id }) => id);
      const here = () => ({
        profiles: ids(useStyleProfileStore.getState().profiles).filter((id) => !id.startsWith('default-')),
        libraries: ids(useCustomShapeLibraryStore.getState().libraries),
        shapes: [...mockShapeItems.keys()],
        shown: Object.keys(useCustomShapeLibraryStore.getState().itemsCache),
        icons: ids(useIconLibraryStore.getState().customIcons),
        presets: ids(useIconPresetStore.getState().customPresets),
      });

      put('old');
      const file = await backup();
      put('new');
      await merge(file);
      expect(here()).toEqual({
        profiles: ['new', 'old'], libraries: ['new', 'old'], shapes: ['shape-new', 'shape-old'], shown: ['shape-new', 'shape-old'],
        icons: ['new', 'old'], presets: ['new', 'old'],
      });

      put('new');
      await replace(file);
      expect(here()).toEqual({
        profiles: ['old'], libraries: ['old'], shapes: ['shape-old'], shown: ['shape-old'],
        icons: ['new', 'old'], presets: ['new', 'old'],
      });
      // The built-in ones are there, once each, and don't count as anybody's.
      const all = ids(useStyleProfileStore.getState().profiles);
      expect(all.length).toBeGreaterThan(1);
      expect(new Set(all).size).toBe(all.length);
      expect((await validateBackup(await backup())).own).toEqual({ styleProfiles: 1, icons: 2 });

      // A backup that holds none of something says nothing about yours.
      put();
      useStyleProfileStore.getState().clearProfiles(); // the built-in ones, as on every device
      const without = await backup();
      put('new');
      useColorPaletteStore.setState({ recentColors: ['#123456'] });
      await replace(without);
      expect(here()).toEqual({
        profiles: ['new'], libraries: ['new'], shapes: ['shape-new'], shown: ['shape-new'], icons: ['new'], presets: ['new'],
      });
    });

    it('a backup with a document that can’t be read isn’t restored at all', async () => {
      seedTestDocument('d1', 'Survey');
      const entries = readArchiveZip(await blobToUint8Array(await createBackup(DEFAULT_BACKUP_OPTIONS)));
      const doc = entries.find(({ path }) => path === 'documents/d1.json')!;
      const manifest = entries.find(({ path }) => path === 'manifest.json')!;
      doc.data = encodeJSON([]);
      const { checksums, ...rest } = decodeJSON<ArchiveManifest>(manifest.data);
      manifest.data = encodeJSON({ ...rest, checksums: { ...checksums, [doc.path]: await computeChecksum(doc.data) } });
      const file = new File([createArchiveZip(entries) as BlobPart], 'damaged.docushark-backup');
      seedTestDocument('d2', 'Made since');

      expect(await validateBackup(file)).toMatchObject({ valid: false, documents: [] });
      const result = await replace(file);
      expect(result.success).toBe(false);
      expect(listed()).toEqual(['Made since', 'Survey']);
    });
  });

  // ---------------------------------------------------------------------------
  // Round-trip integration test
  // ---------------------------------------------------------------------------

  describe('round-trip integration', () => {
    it('export → validate → import preserves data', async () => {
      seedTestDocument('rt-1', 'Round Trip Doc 1');
      seedTestDocument('rt-2', 'Round Trip Doc 2');
      useSettingsStore.setState({ animationDuration: 999 });
      useStyleProfileStore.setState({
        profiles: [{
          id: 'rt-profile',
          name: 'Round Trip Profile',
          properties: { fill: '#abc', stroke: '#def', strokeWidth: 3, opacity: 0.8 },
          createdAt: Date.now(),
          favorite: true,
          scope: 'local' as const,
        }],
      });

      const blob = await createBackup(DEFAULT_BACKUP_OPTIONS);
      const file = new File([blob], 'roundtrip.docushark-backup', { type: 'application/zip' });

      clearAllTestData();
      const validation = await validateBackup(file);
      expect(validation.valid).toBe(true);
      expect(validation.manifest!.contents.documentCount).toBe(2);
      expect(validation.manifest!.contents.styleProfileCount).toBe(1);

      const result = await restoreBackup(file, {
        mode: 'replace',
        conflictResolutions: {},
      });

      expect(result.success).toBe(true);
      expect(result.restored.documents).toBe(2);
      expect(result.restored.settings).toBe(true);
      expect(result.restored.styleProfiles).toBe(1);

      const docs = usePersistenceStore.getState().documents;
      expect(docs['rt-1']?.name).toBe('Round Trip Doc 1');
      expect(docs['rt-2']?.name).toBe('Round Trip Doc 2');

      expect(useSettingsStore.getState().animationDuration).toBe(999);

      const profiles = useStyleProfileStore.getState().profiles.filter(({ id }) => !id.startsWith('default-'));
      expect(profiles).toHaveLength(1);
      expect(profiles[0]!.name).toBe('Round Trip Profile');
      expect(profiles[0]!.favorite).toBe(true);
    });
  });
});
