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
import { useSettingsStore } from '../store/settingsStore';
import { isDefaultProfileId, useStyleProfileStore } from '../store/styleProfileStore';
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
      if (typeof doc?.id !== 'string') throw new Error(`${path} is not a document`);
      return doc;
    });
}

/** Somebody's own style profiles: a backup lists the built-in ones too, which every device has. */
const ownProfiles = ({ data }: ArchiveEntry) => decodeJSON<StyleProfile[]>(data).filter(({ id }) => !isDefaultProfileId(id));

const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** Those here, with the ones they don't have yet. */
function withMissing<T extends { id: string }>(here: T[], incoming: T[]): T[] {
  const ids = new Set(here.map(({ id }) => id));
  return [...here, ...incoming.filter(({ id }) => !ids.has(id))];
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
      const incomingProfiles = ownProfiles(profilesEntry);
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

/**
 * Restore a full backup archive.
 *
 * Restore order: blobs → shape library items → documents → settings/profiles/etc.
 * This ensures references are valid before the documents that use them are loaded.
 */
export async function restoreBackup(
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
        useSettingsStore.setState(settings);
        restored.settings = true;
      } catch (err) {
        warnings.push(`Failed to restore settings: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore style profiles ──────────────────────────────────────────
  if (shouldRestore('includeStyleProfiles')) {
    const profilesEntry = entryMap.get('style-profiles.json');
    if (profilesEntry) {
      try {
        const incomingProfiles = ownProfiles(profilesEntry);

        if (options.mode === 'replace') {
          if (incomingProfiles.length > 0) {
            useStyleProfileStore.getState().clearProfiles();
            useStyleProfileStore.setState((state) => ({ profiles: [...state.profiles, ...incomingProfiles] }));
            restored.styleProfiles = incomingProfiles.length;
          }
        } else {
          // Merge mode: handle conflicts per-profile
          const existingProfiles = useStyleProfileStore.getState().profiles;
          const existingById = new Map(existingProfiles.map((p) => [p.id, p]));
          const merged = [...existingProfiles];

          for (const incoming of incomingProfiles) {
            const conflictId = `profile:${incoming.id}`;
            const resolution = options.conflictResolutions[conflictId];
            const existing = existingById.get(incoming.id);

            if (!existing) {
              merged.push(incoming);
              restored.styleProfiles++;
            } else if (resolution === 'replace') {
              const idx = merged.findIndex((p) => p.id === incoming.id);
              if (idx >= 0) {
                merged[idx] = incoming;
              }
              restored.styleProfiles++;
            } else if (resolution === 'keep-both') {
              const copy = { ...incoming, id: `${incoming.id}-restored`, name: `${incoming.name} (restored)` };
              merged.push(copy);
              restored.styleProfiles++;
            }
            // 'keep-existing' or default: skip
          }

          useStyleProfileStore.setState({ profiles: merged });
        }
      } catch (err) {
        warnings.push(`Failed to restore style profiles: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore color palette ───────────────────────────────────────────
  if (shouldRestore('includeColorPalette')) {
    const paletteEntry = entryMap.get('color-palette.json');
    if (paletteEntry) {
      try {
        const palette = decodeJSON<{ recentColors: string[]; customColor: string }>(paletteEntry.data);
        useColorPaletteStore.setState(palette);
        restored.colorPalette = true;
      } catch (err) {
        warnings.push(`Failed to restore color palette: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore icon library ────────────────────────────────────────────
  if (shouldRestore('includeIconLibrary')) {
    const iconEntry = entryMap.get('icon-library.json');
    if (iconEntry) {
      try {
        // Icons are files, which a restore never removes: they're only added.
        const customIcons = decodeJSON<IconMetadata[]>(iconEntry.data);
        useIconLibraryStore.setState((state) => ({ customIcons: withMissing(state.customIcons, customIcons) }));
        restored.iconLibrary = true;
      } catch (err) {
        warnings.push(`Failed to restore icon library: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore shape libraries ─────────────────────────────────────────
  if (shouldRestore('includeShapeLibraries')) {
    const librariesEntry = entryMap.get('custom-shape-libraries.json');
    if (librariesEntry) {
      try {
        const incomingLibs = decodeJSON<CustomShapeLibrary[]>(librariesEntry.data);

        const items = await restoreShapeItems(entries, warnings);
        restored.shapeLibraryItems = items.ids.size;

        if (options.mode === 'replace') {
          // Only once everything in the backup is stored.
          if (incomingLibs.length > 0 && items.failed === 0) {
            for (const { id } of await blobStorage.listAllShapeItems()) {
              if (!items.ids.has(id)) await blobStorage.deleteShapeItem(id);
            }
            useCustomShapeLibraryStore.setState({ libraries: incomingLibs, selectedLibraryId: null });
            restored.shapeLibraries = incomingLibs.length;
          }
        } else {
          // Merge
          const existingLibs = useCustomShapeLibraryStore.getState().libraries;
          const existingById = new Map(existingLibs.map((l) => [l.id, l]));
          const merged = [...existingLibs];

          for (const incoming of incomingLibs) {
            const conflictId = `library:${incoming.id}`;
            const resolution = options.conflictResolutions[conflictId];
            const existing = existingById.get(incoming.id);

            if (!existing) {
              merged.push(incoming);
              restored.shapeLibraries++;
            } else if (resolution === 'replace') {
              const idx = merged.findIndex((l) => l.id === incoming.id);
              if (idx >= 0) {
                merged[idx] = incoming;
              }
              restored.shapeLibraries++;
            } else if (resolution === 'keep-both') {
              const copy = { ...incoming, id: `${incoming.id}-restored`, name: `${incoming.name} (restored)` };
              merged.push(copy);
              restored.shapeLibraries++;
            }
          }

          useCustomShapeLibraryStore.setState({ libraries: merged });
        }
        // Read the shapes again, for those that came and went.
        useCustomShapeLibraryStore.setState({ isInitialized: false });
        await useCustomShapeLibraryStore.getState().initialize();
      } catch (err) {
        warnings.push(`Failed to restore shape libraries: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore UI preferences ──────────────────────────────────────────
  if (shouldRestore('includeUiPreferences')) {
    const prefsEntry = entryMap.get('ui-preferences.json');
    if (prefsEntry) {
      try {
        const prefs = decodeJSON<Record<string, unknown>>(prefsEntry.data);
        useUIPreferencesStore.setState(prefs);
        restored.uiPreferences = true;
      } catch (err) {
        warnings.push(`Failed to restore UI preferences: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ── Restore icon presets ────────────────────────────────────────────
  if (shouldRestore('includeIconPresets')) {
    const presetsEntry = entryMap.get('icon-presets.json');
    if (presetsEntry) {
      try {
        const presets = decodeJSON<IconPreset[]>(presetsEntry.data);
        useIconPresetStore.setState((state) => ({ customPresets: withMissing(state.customPresets, presets) }));
        restored.iconPresets = true;
      } catch (err) {
        warnings.push(`Failed to restore icon presets: ${err instanceof Error ? err.message : String(err)}`);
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

/** Store the shapes in the backup's libraries. */
async function restoreShapeItems(entries: ArchiveEntry[], warnings: string[]): Promise<{ ids: Set<string>; failed: number }> {
  const ids = new Set<string>();
  let failed = 0;
  for (const { path, data } of entries) {
    if (!path.startsWith('shape-library-items/')) continue;
    try {
      const item = decodeJSON<CustomShapeItem>(data);
      await blobStorage.saveShapeItem(item);
      ids.add(item.id);
    } catch (err) {
      failed += 1;
      warnings.push(`A library shape couldn’t be restored: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ids, failed };
}
