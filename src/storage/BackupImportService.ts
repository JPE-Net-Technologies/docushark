/**
 * Full application backup import/restore service.
 *
 * Validates and restores a `.docushark-backup` archive, in two modes: "merge"
 * adds to what's here, "replace" puts the backup in its place. Neither touches
 * what the backup doesn't hold, and documents only ever go to Trash
 * (`restoreDocuments.ts`). Files are never removed: the storage clean-up takes
 * those that nothing uses.
 *
 * Uses ArchiveUtils for ZIP extraction and integrity validation.
 */

import { nanoid } from 'nanoid';
import type { StoreApi } from 'zustand';
import { whileFilesArrive } from './BlobGarbageCollector';
import { blobStorage } from './BlobStorage';
import {
  fileIdOf,
  readArchiveZip,
  readFileDetails,
  storeArchivedFile,
  readFileAsUint8Array,
  validateChecksums,
  validateManifest,
  decodeJSON,
} from './ArchiveUtils';
import type { ArchiveEntry } from './ArchiveTypes';
import type {
  ArchiveFileDetails,
  ArchiveManifest,
  BackupValidationResult,
  RestoreConflict,
  RestoreOptions,
  RestoreResult,
  ArchiveProgressCallback,
} from './ArchiveTypes';
import type { DiagramDocument } from '../types/Document';
import { usePersistenceStore } from '../store/persistenceStore';
import { isStorageFull } from '../store/storageFull';
import { useSettingsStore } from '../store/settingsStore';
import { isDefaultProfileId, seedProfiles, useStyleProfileStore } from '../store/styleProfileStore';
import { useColorPaletteStore } from '../store/colorPaletteStore';
import { useIconLibraryStore } from '../store/iconLibraryStore';
import type { IconMetadata } from './IconTypes';
import { useIconPresetStore, type IconPreset } from '../store/iconPresetStore';
import { useCustomShapeLibraryStore } from '../store/customShapeLibraryStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { CustomShapeItem, CustomShapeLibrary } from '../storage/ShapeLibraryTypes';
import type { StyleProfile } from '../store/styleProfileStore';
import { arrivalOf, restoreDocuments } from './restoreDocuments';

/** The documents in a backup. Throws when one can't be read. */
function documentsIn(entries: ArchiveEntry[]): DiagramDocument[] {
  return entries
    .filter(({ path }) => path.startsWith('documents/') && path.endsWith('.json'))
    .map(({ path, data }) => {
      const doc = decodeJSON<DiagramDocument | null>(data);
      if (typeof doc?.id !== 'string' || !Array.isArray(doc.pageOrder)) throw new Error(`${path} is not a document`);
      return doc;
    });
}

/**
 * The style profiles a backup brings. It lists the built-in ones too, which
 * every device has. As with documents, a workspace's stay as they are where the
 * workspace is, and elsewhere they come back as somebody's own.
 */
function profilesIn({ data }: ArchiveEntry): { profiles: StyleProfile[]; favorites: string[] } {
  const all = decodeJSON<StyleProfile[]>(data);
  const inWorkspace = new Set(workspaceProfiles().map(({ id }) => id));
  const isHere = ({ id }: StyleProfile) => isDefaultProfileId(id) || inWorkspace.has(id);
  const profiles = all
    .filter((profile) => !isHere(profile))
    .map((profile): StyleProfile => {
      if (profile.scope !== 'workspace') return profile;
      const { collectionIds: _theirs, ...rest } = profile;
      // The same id each time, so that merging the backup again doesn't add it again.
      return { ...rest, id: `copy-of-${profile.id}`, scope: 'local' };
    })
    // Such a copy may have been shared with this workspace since.
    .filter((profile) => !isHere(profile));
  return { profiles, favorites: all.filter(({ id, favorite }) => favorite && isDefaultProfileId(id)).map(({ id }) => id) };
}

const workspaceProfiles = () => useStyleProfileStore.getState().profiles.filter(({ scope }) => scope === 'workspace');

const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** That a part of a backup stayed out, and why, as somebody can use it. */
function notRestored(what: string, error: unknown): string {
  console.error(`[backup] ${what} not restored:`, error);
  return `${what} couldn’t be restored. ${isStorageFull(error) ? 'This device’s storage is full.' : 'They can’t be read.'}`;
}

/** Those that aren't here yet. */
function missingFrom<T extends { id: string }>(here: T[], incoming: T[]): T[] {
  const ids = new Set(here.map(({ id }) => id));
  return incoming.filter(({ id }) => !ids.has(id));
}

/**
 * Change a stored store at once, or not at all. zustand writes it after the
 * change, and throws when there's no room: what's stored is still what was
 * here, so the store goes back to that.
 */
function change<S extends object>(store: Pick<StoreApi<S>, 'getState' | 'setState'>, to: Partial<S>): void {
  const before = store.getState();
  try {
    store.setState(to);
  } catch (error) {
    try {
      store.setState(before);
    } catch {
      // Not written, and it doesn't need to be.
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate a backup file without restoring it.
 * Returns a summary of the archive contents and any conflicts with existing data.
 */
export async function validateBackup(file: File): Promise<BackupValidationResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const conflicts: RestoreConflict[] = [];

  let manifest: ArchiveManifest | null = null;
  let entries: ArchiveEntry[];

  // Read and parse ZIP
  try {
    const zipData = await readFileAsUint8Array(file);
    entries = readArchiveZip(zipData);
  } catch (err) {
    return {
      valid: false,
      manifest: null,
      errors: [`Failed to read archive: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [],
      conflicts: [],
      documents: [],
      own: { styleProfiles: 0, icons: 0 },
    };
  }

  // Find and validate manifest
  const manifestEntry = entries.find((e) => e.path === 'manifest.json');
  if (!manifestEntry) {
    return {
      valid: false,
      manifest: null,
      errors: ['Archive is missing manifest.json'],
      warnings: [],
      conflicts: [],
      documents: [],
      own: { styleProfiles: 0, icons: 0 },
    };
  }

  try {
    const raw = decodeJSON(manifestEntry.data);
    manifest = validateManifest(raw);
  } catch (err) {
    return {
      valid: false,
      manifest: null,
      errors: [`Invalid manifest: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [],
      conflicts: [],
      documents: [],
      own: { styleProfiles: 0, icons: 0 },
    };
  }

  if (manifest.type !== 'docushark-backup') {
    errors.push(`Unexpected archive type: ${manifest.type}. Expected docushark-backup.`);
  }

  // Verify checksums
  const mismatches = await validateChecksums(entries, manifest.checksums);
  if (mismatches.length > 0) {
    errors.push(`Checksum mismatch for: ${mismatches.join(', ')}`);
  }

  let documents: DiagramDocument[] = [];
  try {
    documents = documentsIn(entries);
  } catch (err) {
    errors.push(`A document in it can't be read: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Detect document conflicts: here, and not as in the backup
  const existingDocs = usePersistenceStore.getState().documents;
  for (const doc of documents) {
    if (arrivalOf(doc) !== 'changed') continue;
    const existing = existingDocs[doc.id];
    conflicts.push({
      id: `doc:${doc.id}`,
      type: 'document',
      existingName: existing?.name ?? doc.name,
      incomingName: doc.name,
      existingModifiedAt: existing?.modifiedAt ?? 0,
      incomingModifiedAt: doc.modifiedAt,
    });
  }

  const own = { styleProfiles: 0, icons: 0 };
  const iconsEntry = entries.find((e) => e.path === 'icon-library.json');
  if (iconsEntry) own.icons = decodeJSON<IconMetadata[]>(iconsEntry.data).length;

  // Detect style profile conflicts
  const profilesEntry = entries.find((e) => e.path === 'style-profiles.json');
  if (profilesEntry) {
    try {
      const incomingProfiles = profilesIn(profilesEntry).profiles;
      own.styleProfiles = incomingProfiles.length;
      const existingProfiles = useStyleProfileStore.getState().profiles;
      const existingById = new Map(existingProfiles.map((p) => [p.id, p]));

      for (const incoming of incomingProfiles) {
        const existing = existingById.get(incoming.id);
        if (existing && !same(existing, incoming)) {
          conflicts.push({
            id: `profile:${incoming.id}`,
            type: 'style-profile',
            existingName: existing.name,
            incomingName: incoming.name,
            existingModifiedAt: existing.createdAt,
            incomingModifiedAt: incoming.createdAt,
          });
        }
      }
    } catch {
      warnings.push('Could not parse style profiles for conflict detection');
    }
  }

  // Detect shape library conflicts
  const librariesEntry = entries.find((e) => e.path === 'custom-shape-libraries.json');
  if (librariesEntry) {
    try {
      const incomingLibs = decodeJSON<CustomShapeLibrary[]>(librariesEntry.data);
      const existingLibs = useCustomShapeLibraryStore.getState().libraries;
      const existingById = new Map(existingLibs.map((l) => [l.id, l]));

      for (const incoming of incomingLibs) {
        const existing = existingById.get(incoming.id);
        if (existing && !same(existing, incoming)) {
          conflicts.push({
            id: `library:${incoming.id}`,
            type: 'shape-library',
            existingName: existing.name,
            incomingName: incoming.name,
            existingModifiedAt: existing.modifiedAt,
            incomingModifiedAt: incoming.modifiedAt,
          });
        }
      }
    } catch {
      warnings.push('Could not parse shape libraries for conflict detection');
    }
  }

  return {
    valid: errors.length === 0,
    manifest,
    errors,
    warnings,
    conflicts,
    documents,
    own,
  };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/** Restore a full backup archive: its files, then the documents that use them, then the rest. */
export function restoreBackup(...args: Parameters<typeof restore>): Promise<RestoreResult> {
  return whileFilesArrive(() => restore(...args));
}

async function restore(
  file: File,
  options: RestoreOptions,
  onProgress?: ArchiveProgressCallback
): Promise<RestoreResult> {
  const startTime = Date.now();
  const progress = onProgress ?? (() => {});
  const warnings: string[] = [];
  const restored: RestoreResult['restored'] = {
    documents: 0,
    blobs: 0,
    settings: false,
    styleProfiles: 0,
    colorPalette: false,
    shapeLibraries: 0,
    shapeLibraryItems: 0,
    iconLibrary: false,
    uiPreferences: false,
    iconPresets: false,
  };
  let trashed = 0;

  // ── Read archive ────────────────────────────────────────────────────
  progress({ phase: 'reading', current: 0, total: 1, detail: 'Reading archive' });

  let entries: ArchiveEntry[];
  let manifest: ArchiveManifest;

  try {
    const zipData = await readFileAsUint8Array(file);
    entries = readArchiveZip(zipData);
  } catch (err) {
    return {
      success: false,
      restored,
      trashed,
      warnings: [`Failed to read archive: ${err instanceof Error ? err.message : String(err)}`],
      durationMs: Date.now() - startTime,
    };
  }

  const manifestEntry = entries.find((e) => e.path === 'manifest.json');
  if (!manifestEntry) {
    return {
      success: false,
      restored,
      trashed,
      warnings: ['Archive is missing manifest.json'],
      durationMs: Date.now() - startTime,
    };
  }

  try {
    manifest = validateManifest(decodeJSON(manifestEntry.data));
  } catch (err) {
    return {
      success: false,
      restored,
      trashed,
      warnings: [`Invalid manifest: ${err instanceof Error ? err.message : String(err)}`],
      durationMs: Date.now() - startTime,
    };
  }

  // ── Validate checksums ──────────────────────────────────────────────
  progress({ phase: 'validating', current: 0, total: 1, detail: 'Verifying integrity' });

  const mismatches = await validateChecksums(entries, manifest.checksums);
  if (mismatches.length > 0) {
    return {
      success: false,
      restored,
      trashed,
      warnings: [`Checksum verification failed for: ${mismatches.join(', ')}`],
      durationMs: Date.now() - startTime,
    };
  }

  const shouldRestore = (category: string) => {
    if (!options.categories) return true;
    const key = category as keyof NonNullable<RestoreOptions['categories']>;
    return options.categories[key] !== false;
  };

  // Read every document before anything here changes.
  let documents: DiagramDocument[];
  try {
    documents = shouldRestore('includeDocuments') ? documentsIn(entries) : [];
  } catch (err) {
    return {
      success: false,
      restored,
      trashed,
      warnings: [`A document in it can't be read: ${err instanceof Error ? err.message : String(err)}`],
      durationMs: Date.now() - startTime,
    };
  }

  // Index entries by path for quick lookup
  const entryMap = new Map(entries.map((e) => [e.path, e]));

  // ── Restore files ───────────────────────────────────────────────────
  if (shouldRestore('includeBlobs')) {
    const blobEntries = entries.filter((e) => fileIdOf(e.path) !== null);
    const details = fileDetails(entries);
    progress({ phase: 'restoring-blobs', current: 0, total: blobEntries.length, detail: 'Restoring files' });

    for (let i = 0; i < blobEntries.length; i++) {
      const entry = blobEntries[i]!;

      try {
        if (await storeArchivedFile(fileIdOf(entry.path)!, entry.data, details)) restored.blobs++;
      } catch (err) {
        warnings.push(`A file couldn’t be restored: ${err instanceof Error ? err.message : String(err)}`);
      }

      progress({ phase: 'restoring-blobs', current: i + 1, total: blobEntries.length, detail: `File ${i + 1} of ${blobEntries.length}` });
    }
  }

  // ── Restore documents ───────────────────────────────────────────────
  progress({ phase: 'restoring-documents', current: 0, total: 1, detail: 'Restoring documents' });
  const outcome = restoreDocuments(documents, options);
  restored.documents = outcome.restored.length;
  trashed = outcome.trashed;
  warnings.push(...outcome.warnings);
  for (const { blobReferences = [] } of outcome.restored) {
    for (const blobId of blobReferences) {
      await blobStorage.incrementUsageCount(blobId).catch(() => {
        // Non-fatal
      });
    }
  }

  // ── Restore settings ────────────────────────────────────────────────
  progress({ phase: 'restoring-settings', current: 0, total: 1, detail: 'Restoring settings' });

  if (shouldRestore('includeSettings')) {
    const settingsEntry = entryMap.get('settings.json');
    if (settingsEntry) {
      try {
        const settings = decodeJSON<Record<string, unknown>>(settingsEntry.data);
        change(useSettingsStore, settings);
        restored.settings = true;
      } catch (err) {
        warnings.push(notRestored('The backup’s settings', err));
      }
    }
  }

  // ── Restore style profiles ──────────────────────────────────────────
  if (shouldRestore('includeStyleProfiles')) {
    const profilesEntry = entryMap.get('style-profiles.json');
    if (profilesEntry) {
      try {
        const { profiles: incomingProfiles, favorites } = profilesIn(profilesEntry);

        if (options.mode === 'replace') {
          if (incomingProfiles.length > 0) {
            change(useStyleProfileStore, {
              profiles: seedProfiles([...workspaceProfiles(), ...incomingProfiles], favorites),
              favoriteDefaultIds: favorites,
              recentProfileIds: [],
            });
            restored.styleProfiles = incomingProfiles.length;
          }
        } else {
          // Merge mode: handle conflicts per-profile
          const existingProfiles = useStyleProfileStore.getState().profiles;
          const existingById = new Map(existingProfiles.map((p) => [p.id, p]));
          const merged = [...existingProfiles];
          let count = 0;

          for (const incoming of incomingProfiles) {
            const conflictId = `profile:${incoming.id}`;
            const resolution = options.conflictResolutions[conflictId];
            const existing = existingById.get(incoming.id);

            if (!existing) {
              merged.push(incoming);
              count++;
            } else if (resolution === 'replace') {
              const idx = merged.findIndex((p) => p.id === incoming.id);
              if (idx >= 0) {
                merged[idx] = incoming;
              }
              count++;
            } else if (resolution === 'keep-both') {
              merged.push({ ...incoming, id: nanoid(), name: `${incoming.name} (restored)` });
              count++;
            }
            // 'keep-existing' or default: skip
          }

          if (count > 0) change(useStyleProfileStore, { profiles: merged });
          restored.styleProfiles = count;
        }
      } catch (err) {
        warnings.push(notRestored('The backup’s style profiles', err));
      }
    }
  }

  // ── Restore color palette ───────────────────────────────────────────
  if (shouldRestore('includeColorPalette')) {
    const paletteEntry = entryMap.get('color-palette.json');
    if (paletteEntry) {
      try {
        const palette = decodeJSON<{ recentColors: string[]; customColor: string }>(paletteEntry.data);
        change(useColorPaletteStore, palette);
        restored.colorPalette = true;
      } catch (err) {
        warnings.push(notRestored('The backup’s recent colors', err));
      }
    }
  }

  // ── Restore icon library ────────────────────────────────────────────
  if (shouldRestore('includeIconLibrary')) {
    const iconEntry = entryMap.get('icon-library.json');
    if (iconEntry) {
      try {
        // Icons are files, which a restore never removes: they're only added.
        const { customIcons } = useIconLibraryStore.getState();
        const added = missingFrom(customIcons, decodeJSON<IconMetadata[]>(iconEntry.data));
        if (added.length > 0) change(useIconLibraryStore, { customIcons: [...customIcons, ...added] });
        restored.iconLibrary = added.length > 0;
      } catch (err) {
        warnings.push(notRestored('The backup’s icons', err));
      }
    }
  }

  // ── Restore shape libraries ─────────────────────────────────────────
  if (shouldRestore('includeShapeLibraries')) {
    const librariesEntry = entryMap.get('custom-shape-libraries.json');
    if (librariesEntry) {
      try {
        const outcome = await restoreShapeLibraries(
          decodeJSON<CustomShapeLibrary[]>(librariesEntry.data),
          entries.filter(({ path }) => path.startsWith('shape-library-items/')).map(({ data }) => decodeJSON<CustomShapeItem>(data)),
          options,
        );
        restored.shapeLibraries = outcome.libraries;
        restored.shapeLibraryItems = outcome.items;
        // Read the shapes again, for those that came and went.
        useCustomShapeLibraryStore.setState({ isInitialized: false });
        await useCustomShapeLibraryStore.getState().initialize();
      } catch (err) {
        warnings.push(notRestored('The backup’s shape libraries', err));
      }
    }
  }

  // ── Restore UI preferences ──────────────────────────────────────────
  if (shouldRestore('includeUiPreferences')) {
    const prefsEntry = entryMap.get('ui-preferences.json');
    if (prefsEntry) {
      try {
        const prefs = decodeJSON<Record<string, unknown>>(prefsEntry.data);
        change(useUIPreferencesStore, prefs);
        restored.uiPreferences = true;
      } catch (err) {
        warnings.push(notRestored('The backup’s panel layout', err));
      }
    }
  }

  // ── Restore icon presets ────────────────────────────────────────────
  if (shouldRestore('includeIconPresets')) {
    const presetsEntry = entryMap.get('icon-presets.json');
    if (presetsEntry) {
      try {
        const { customPresets } = useIconPresetStore.getState();
        const added = missingFrom(customPresets, decodeJSON<IconPreset[]>(presetsEntry.data));
        if (added.length > 0) change(useIconPresetStore, { customPresets: [...customPresets, ...added] });
        restored.iconPresets = added.length > 0;
      } catch (err) {
        warnings.push(notRestored('The backup’s icon presets', err));
      }
    }
  }

  progress({ phase: 'done', current: 1, total: 1 });

  return {
    success: true,
    restored,
    trashed,
    warnings,
    durationMs: Date.now() - startTime,
  };
}

/** What a backup's files are. Of an older one it's known at least which are icons: SVG, which their bytes don't say. */
function fileDetails(entries: ArchiveEntry[]): ArchiveFileDetails {
  const icons = entries.find(({ path }) => path === 'icon-library.json');
  const fromIcons = (icons ? decodeJSON<IconMetadata[]>(icons.data) : []).flatMap(({ blobId, name, originalFilename }) =>
    blobId ? [[blobId, { name: originalFilename ?? `${name}.svg`, type: 'image/svg+xml' }] as const] : [],
  );
  return { ...Object.fromEntries(fromIcons), ...readFileDetails(entries) };
}

/**
 * The backup's shape libraries, with their shapes: in the place of those here
 * (Replace), or beside them (Merge, unless somebody chose otherwise for one).
 * Nothing goes before what replaces it is stored, and if that doesn't fit,
 * everything stays as it was.
 */
async function restoreShapeLibraries(
  incoming: CustomShapeLibrary[],
  shapes: CustomShapeItem[],
  { mode, conflictResolutions }: RestoreOptions,
): Promise<{ libraries: number; items: number }> {
  if (incoming.length === 0) return { libraries: 0, items: 0 };
  const here = useCustomShapeLibraryStore.getState().libraries;
  const stored = new Map((await blobStorage.listAllShapeItems()).map((item) => [item.id, item]));

  const brought: CustomShapeLibrary[] = [];
  const put: CustomShapeItem[] = [];
  for (const library of incoming) {
    const isHere = mode !== 'replace' && here.some(({ id }) => id === library.id);
    const choice = isHere ? (conflictResolutions[`library:${library.id}`] ?? 'keep-existing') : 'add';
    if (choice === 'keep-existing') continue;
    const id = choice === 'keep-both' ? nanoid() : library.id;
    brought.push(choice === 'keep-both' ? { ...library, id, name: `${library.name} (restored)` } : library);
    for (const shape of shapes.filter(({ libraryId }) => libraryId === library.id)) {
      // A shape that another library here has stays there, and this one is its copy.
      const takesItsPlace = mode === 'replace' || (stored.get(shape.id)?.libraryId ?? id) === id;
      put.push({ ...shape, libraryId: id, id: takesItsPlace ? shape.id : nanoid() });
    }
  }

  const written: CustomShapeItem[] = [];
  try {
    for (const item of put) {
      await blobStorage.saveShapeItem(item);
      written.push(item);
    }
    // A library made while the shapes were stored stays.
    const { libraries: now, selectedLibraryId } = useCustomShapeLibraryStore.getState();
    const libraries = mode === 'replace' ? now.filter(({ id }) => !here.some((library) => library.id === id)) : [...now];
    for (const library of brought) {
      const at = libraries.findIndex(({ id }) => id === library.id);
      if (at === -1) libraries.push(library);
      else libraries[at] = library;
    }
    const stays = libraries.some(({ id }) => id === selectedLibraryId);
    if (brought.length > 0) change(useCustomShapeLibraryStore, { libraries, selectedLibraryId: stays ? selectedLibraryId : null });
  } catch (error) {
    for (const { id } of written) {
      const before = stored.get(id);
      await (before ? blobStorage.saveShapeItem(before) : blobStorage.deleteShapeItem(id));
    }
    throw error;
  }

  const kept = new Set(put.map(({ id }) => id));
  const replaced = new Set(mode === 'replace' ? here.map(({ id }) => id) : incoming.filter(({ id }) => conflictResolutions[`library:${id}`] === 'replace').map(({ id }) => id));
  for (const { id, libraryId } of stored.values()) {
    if (!kept.has(id) && replaced.has(libraryId)) await blobStorage.deleteShapeItem(id);
  }
  return { libraries: brought.length, items: put.length };
}
