/**
 * Backup & Restore settings tab.
 *
 * Provides UI for:
 * - Exporting a full application backup with selective categories
 * - Importing/restoring from a .docushark-backup archive
 * - Conflict resolution for merge-mode imports
 */

import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { FileText, Image as ImageIcon, Palette, Paintbrush, Library, Settings, Package } from 'lucide-react';
import { Icon } from '../icons';
import type {
  BackupOptions,
  ArchiveProgress,
  BackupValidationResult,
  RestoreConflict,
  ConflictResolution,
  RestoreMode,
  RestoreResult,
} from '../../storage/ArchiveTypes';
import { DEFAULT_BACKUP_OPTIONS } from '../../storage/ArchiveTypes';
import {
  estimateBackupSize,
  createAndDownloadBackup,
  getLastBackupTimestamp,
} from '../../storage/BackupExportService';
import { validateBackup, restoreBackup } from '../../storage/BackupImportService';
import { workspaceDocumentsIn } from '../../storage/restoreDocuments';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useNotificationStore } from '../../store/notificationStore';
import { confirmDialog } from '../confirm/confirmStore';
import { countOf, listOf, replaceQuestion } from './replaceQuestion';
import './BackupSettings.css';
import { RichSelect, type RichSelectItem } from '../components/RichSelect';

const RESOLUTION_ITEMS: RichSelectItem<ConflictResolution>[] = [
  { value: 'keep-existing', label: 'Keep Existing' },
  { value: 'replace', label: 'Replace' },
  { value: 'keep-both', label: 'Keep Both' },
];

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const size = sizes[i] ?? 'GB';
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${size}`;
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleString();
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function BackupSettings() {
  // ── Export state ─────────────────────────────────────────────────────
  const [options, setOptions] = useState<BackupOptions>({ ...DEFAULT_BACKUP_OPTIONS });
  const [estimatedSize, setEstimatedSize] = useState<number | null>(null);
  const [isEstimating, setIsEstimating] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ArchiveProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [lastBackup, setLastBackup] = useState<number | null>(getLastBackupTimestamp());

  // ── Import state ────────────────────────────────────────────────────
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validation, setValidation] = useState<BackupValidationResult | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('merge');
  const [conflictResolutions, setConflictResolutions] = useState<Record<string, ConflictResolution>>({});
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreProgress, setRestoreProgress] = useState<ArchiveProgress | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  /** The file chosen last: an earlier one, still being read, has nothing more to say. */
  const chosen = useRef<File | null>(null);
  const isGone = useRef(false);
  useEffect(() => {
    isGone.current = false;
    return () => {
      isGone.current = true;
    };
  }, []);

  // ── Estimate size on option change ──────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setIsEstimating(true);
    estimateBackupSize(options)
      .then((est) => {
        if (!cancelled) {
          setEstimatedSize(est.uncompressedBytes);
          setIsEstimating(false);
        }
      })
      .catch(() => {
        if (!cancelled) setIsEstimating(false);
      });
    return () => { cancelled = true; };
  }, [options]);

  // ── Option toggles ─────────────────────────────────────────────────
  const toggleOption = useCallback((key: keyof BackupOptions) => {
    setOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const selectAll = useCallback(() => {
    setOptions({ ...DEFAULT_BACKUP_OPTIONS });
  }, []);

  const deselectAll = useCallback(() => {
    setOptions({
      includeDocuments: false,
      includeBlobs: false,
      includeSettings: false,
      includeStyleProfiles: false,
      includeColorPalette: false,
      includeShapeLibraries: false,
      includeIconLibrary: false,
      includeUiPreferences: false,
      includeIconPresets: false,
    });
  }, []);

  const hasAnySelected = Object.values(options).some(Boolean);

  // ── Export handler ──────────────────────────────────────────────────
  const handleExport = useCallback(async () => {
    setIsExporting(true);
    setExportError(null);
    setExportProgress(null);

    try {
      await createAndDownloadBackup(options, (progress) => {
        setExportProgress(progress);
      });
      setLastBackup(getLastBackupTimestamp());
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setIsExporting(false);
    }
  }, [options]);

  // ── File selection ──────────────────────────────────────────────────
  const handleFileSelect = useCallback(async (file: File) => {
    chosen.current = file;
    setSelectedFile(file);
    setValidation(null);
    setRestoreResult(null);
    setRestoreError(null);
    setConflictResolutions({});
    setIsValidating(true);

    try {
      const result = await validateBackup(file);
      if (chosen.current !== file) return;
      setValidation(result);

      // Set default conflict resolutions
      const defaults: Record<string, ConflictResolution> = {};
      for (const conflict of result.conflicts) {
        defaults[conflict.id] = 'keep-existing';
      }
      setConflictResolutions(defaults);
    } catch (err) {
      if (chosen.current !== file) return;
      setValidation({
        valid: false,
        manifest: null,
        errors: [err instanceof Error ? err.message : 'Validation failed'],
        warnings: [],
        conflicts: [],
        documents: [],
        own: { styleProfiles: 0, icons: 0 },
      });
    } finally {
      if (chosen.current === file) setIsValidating(false);
    }
  }, []);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Or choosing the same file again would change nothing, and say nothing.
    e.target.value = '';
    if (file) {
      handleFileSelect(file);
    }
  }, [handleFileSelect]);

  // ── Drag and drop ───────────────────────────────────────────────────
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragActive(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragActive(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragActive(false);
    const file = e.dataTransfer.files[0];
    if (file) {
      handleFileSelect(file);
    }
  }, [handleFileSelect]);

  // ── Conflict resolution ─────────────────────────────────────────────
  const setResolution = useCallback((conflictId: string, resolution: ConflictResolution) => {
    setConflictResolutions((prev) => ({ ...prev, [conflictId]: resolution }));
  }, []);

  // ── Restore handler ─────────────────────────────────────────────────
  const handleRestore = useCallback(async () => {
    if (!selectedFile || !validation?.valid) return;
    if (restoreMode === 'replace' && !(await confirmDialog(replaceQuestion(validation)))) return;

    setIsRestoring(true);
    setRestoreError(null);
    setRestoreResult(null);
    setRestoreProgress(null);

    try {
      const result = await restoreBackup(
        selectedFile,
        { mode: restoreMode, conflictResolutions },
        (progress) => {
          setRestoreProgress(progress);
        }
      );
      setRestoreResult(result);
      if (isGone.current) sayElsewhere(result);
      if (result.success) {
        // Restored again, it would add the same copies once more.
        setSelectedFile(null);
        setValidation(null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Restore failed';
      setRestoreError(message);
      if (isGone.current) useNotificationStore.getState().error(message, { title: 'Backup not restored' });
    } finally {
      setIsRestoring(false);
    }
  }, [selectedFile, validation, restoreMode, conflictResolutions]);

  // Signing in, or opening another workspace, changes which documents one has.
  const registryEntries = useDocumentRegistry((s) => s.entries);
  const inWorkspace = useMemo(
    () => workspaceDocumentsIn(validation?.documents ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- registryEntries is what it reads
    [validation, registryEntries],
  );

  // ── Render ──────────────────────────────────────────────────────────
  const optionItems: Array<{ key: keyof BackupOptions; label: string; detail?: string }> = [
    { key: 'includeDocuments', label: 'Documents', detail: 'Yours on this device, and workspace documents you opened here' },
    { key: 'includeBlobs', label: 'Images & Files', detail: 'Embedded images, icons, attachments' },
    { key: 'includeSettings', label: 'Settings', detail: 'App preferences' },
    { key: 'includeStyleProfiles', label: 'Style Profiles' },
    { key: 'includeColorPalette', label: 'Color Palette', detail: 'Recent colors' },
    { key: 'includeShapeLibraries', label: 'Shape Libraries', detail: 'Custom shape collections' },
    { key: 'includeIconLibrary', label: 'Icon Library', detail: 'Custom uploaded icons' },
    { key: 'includeUiPreferences', label: 'UI Preferences', detail: 'Panel layout, expanded sections' },
    { key: 'includeIconPresets', label: 'Icon Presets', detail: 'Custom icon display presets' },
  ];

  return (
    <div className="backup-settings">
      {/* ── Export Section ──────────────────────────────────────────── */}
      <div className="backup-section">
        <h3 className="backup-section-title">Export Backup</h3>
        <p className="backup-section-description">
          Export your application data as a portable archive. Choose which data to include.
        </p>

        <div className="backup-select-actions">
          <button className="backup-link-btn" onClick={selectAll}>Select All</button>
          <button className="backup-link-btn" onClick={deselectAll}>Deselect All</button>
        </div>

        <div className="backup-options">
          {optionItems.map(({ key, label, detail }) => (
            <label key={key} className="backup-option-row">
              <input
                type="checkbox"
                checked={options[key]}
                onChange={() => toggleOption(key)}
                disabled={isExporting}
              />
              <span className="backup-option-label">
                {label}
                {detail && <span className="option-detail">— {detail}</span>}
              </span>
            </label>
          ))}
        </div>

        <div className="backup-size-info">
          <span>Estimated size:</span>
          <span className="backup-size-value">
            {isEstimating ? 'Calculating...' : estimatedSize !== null ? `~${formatBytes(estimatedSize)}` : '—'}
          </span>
          <span>(uncompressed; archive will be smaller)</span>
        </div>

        {lastBackup && (
          <div className="backup-last-info">
            Last backup: {formatTimestamp(lastBackup)}
          </div>
        )}

        <div className="backup-actions">
          <button
            className="backup-btn backup-btn-primary"
            onClick={handleExport}
            disabled={isExporting || !hasAnySelected}
          >
            {isExporting ? 'Exporting...' : 'Export Backup'}
          </button>
        </div>

        {isExporting && exportProgress && (
          <div className="backup-progress-container">
            <div className="backup-progress-bar-track">
              <div
                className="backup-progress-bar-fill"
                style={{ width: `${exportProgress.total > 0 ? (exportProgress.current / exportProgress.total) * 100 : 0}%` }}
              />
            </div>
            <div className="backup-progress-detail">
              {exportProgress.detail ?? exportProgress.phase}
            </div>
          </div>
        )}

        {exportError && (
          <div className="backup-result backup-result-error">{exportError}</div>
        )}
      </div>

      {/* ── Import Section ──────────────────────────────────────────── */}
      <div className="backup-section">
        <h3 className="backup-section-title">Restore from Backup</h3>
        <p className="backup-section-description">
          Import a previously exported backup archive to restore your data.
        </p>

        {/* File drop zone */}
        <button
          type="button"
          className={`backup-dropzone ${isDragActive ? 'drag-active' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <span className="backup-dropzone-label">
            {selectedFile
              ? <>Selected: <strong>{selectedFile.name}</strong> ({formatBytes(selectedFile.size)})</>
              : <>Drop a <strong>.docushark-backup</strong> file here, or click to browse</>
            }
          </span>
          <span className="backup-dropzone-hint">.docushark-backup files only</span>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".docushark-backup,.zip"
          style={{ display: 'none' }}
          onChange={handleFileInput}
        />

        {/* Validation loading */}
        {isValidating && (
          <div className="backup-validation">
            <p className="backup-validation-title">Reading the backup…</p>
          </div>
        )}

        {/* Validation summary */}
        {validation && !isValidating && (
          <div className="backup-validation">
            <p className="backup-validation-title">
              {validation.valid ? 'This backup can be restored' : 'This file can’t be restored'}
            </p>
            {validation.manifest && (
              <>
                <div className="backup-validation-item">
                  <Icon icon={FileText} size={14} />{countOf(validation.manifest.contents.documentCount, 'document')}
                </div>
                {validation.manifest.contents.blobCount > 0 && (
                  <div className="backup-validation-item">
                    <Icon icon={ImageIcon} size={14} />{countOf(validation.manifest.contents.blobCount, 'file')} ({formatBytes(validation.manifest.contents.blobTotalSize)})
                  </div>
                )}
                {validation.own.styleProfiles > 0 && (
                  <div className="backup-validation-item">
                    <Icon icon={Paintbrush} size={14} />{countOf(validation.own.styleProfiles, 'style profile')}
                  </div>
                )}
                {validation.manifest.contents.shapeLibraryCount > 0 && (
                  <div className="backup-validation-item">
                    <Icon icon={Library} size={14} />{countOf(validation.manifest.contents.shapeLibraryCount, 'shape library', 'shape libraries')},{' '}
                    {countOf(validation.manifest.contents.shapeLibraryItemCount, 'shape')}
                  </div>
                )}
                {validation.manifest.contents.hasSettings && (
                  <div className="backup-validation-item"><Icon icon={Settings} size={14} />Settings</div>
                )}
                {validation.manifest.contents.hasColorPalette && (
                  <div className="backup-validation-item"><Icon icon={Palette} size={14} />Recent colors</div>
                )}
                {validation.own.icons > 0 && (
                  <div className="backup-validation-item"><Icon icon={Package} size={14} />{countOf(validation.own.icons, 'icon')}</div>
                )}
                <div className="backup-validation-item" style={{ marginTop: 4, fontSize: 11, opacity: 0.7 }}>
                  Made {formatTimestamp(validation.manifest.createdAt)} with DocuShark {validation.manifest.appVersion}
                </div>
              </>
            )}
            {inWorkspace.here > 0 && (
              <p className="backup-validation-note">
                {countOf(inWorkspace.here, 'document')} in it {inWorkspace.here === 1 ? 'is' : 'are'} in your workspace already, and{' '}
                {inWorkspace.here === 1 ? 'stays as it is' : 'stay as they are'}.
              </p>
            )}
            {inWorkspace.copies > 0 && (
              <p className="backup-validation-note">
                {countOf(inWorkspace.copies, 'document')} in it came from a workspace that isn’t open here, and{' '}
                {inWorkspace.copies === 1 ? 'comes back as a personal copy' : 'come back as personal copies'}. If you can still open
                that workspace, open it before you restore.
              </p>
            )}
            {validation.errors.map((err, i) => (
              <p key={i} className="backup-validation-error">{err}</p>
            ))}
            {validation.warnings.map((warn, i) => (
              <p key={i} className="backup-validation-warning">{warn}</p>
            ))}
          </div>
        )}

        {/* Restore mode toggle */}
        {validation?.valid && (
          <>
            <div className="backup-mode-toggle">
              <button
                type="button"
                className={`backup-mode-option ${restoreMode === 'merge' ? 'active' : ''}`}
                aria-pressed={restoreMode === 'merge'}
                onClick={() => setRestoreMode('merge')}
              >
                Merge
                <div className="backup-mode-description">Adds what’s in the backup to what’s here</div>
              </button>
              <button
                type="button"
                className={`backup-mode-option ${restoreMode === 'replace' ? 'active' : ''}`}
                aria-pressed={restoreMode === 'replace'}
                onClick={() => setRestoreMode('replace')}
              >
                Replace
                <div className="backup-mode-description">Puts the backup in place of what’s here</div>
              </button>
            </div>

            {/* Conflicts */}
            {restoreMode === 'merge' && validation.conflicts.length > 0 && (
              <div className="backup-conflicts">
                <p className="backup-conflicts-title">
                  {countOf(validation.conflicts.length, 'item')} {validation.conflicts.length === 1 ? 'is' : 'are'} here already, and
                  different. Choose for each:
                </p>
                {validation.conflicts.map((conflict) => (
                  <ConflictRow
                    key={conflict.id}
                    conflict={conflict}
                    resolution={conflictResolutions[conflict.id] ?? 'keep-existing'}
                    onResolve={(res) => setResolution(conflict.id, res)}
                  />
                ))}
              </div>
            )}

            {/* Restore button */}
            <div className="backup-actions">
              <button
                className={`backup-btn ${restoreMode === 'replace' ? 'backup-btn-danger' : 'backup-btn-primary'}`}
                onClick={handleRestore}
                disabled={isRestoring}
              >
                {isRestoring
                  ? 'Restoring…'
                  : restoreMode === 'replace'
                    ? 'Replace…'
                    : 'Merge'
                }
              </button>
            </div>

            {/* Restore progress */}
            {isRestoring && restoreProgress && (
              <div className="backup-progress-container">
                <div className="backup-progress-bar-track">
                  <div
                    className="backup-progress-bar-fill"
                    style={{ width: `${restoreProgress.total > 0 ? (restoreProgress.current / restoreProgress.total) * 100 : 0}%` }}
                  />
                </div>
                <div className="backup-progress-detail">
                  {restoreProgress.detail ?? restoreProgress.phase}
                </div>
              </div>
            )}
          </>
        )}

        {/* Restore result */}
        {restoreResult && <RestoreOutcome result={restoreResult} />}

        {restoreError && (
          <div className="backup-result backup-result-error" role="alert">{restoreError}</div>
        )}
      </div>
    </div>
  );
}

/** What a restore did, in a sentence or two. What it couldn't do is in its `warnings`. */
function whatItDid({ success, restored, trashed, warnings }: RestoreResult): string {
  const brought = [
    ...(restored.documents > 0 ? [countOf(restored.documents, 'document')] : []),
    ...(restored.blobs > 0 ? [countOf(restored.blobs, 'file')] : []),
    ...(restored.styleProfiles > 0 ? [countOf(restored.styleProfiles, 'style profile')] : []),
    ...(restored.shapeLibraries > 0 ? [countOf(restored.shapeLibraries, 'shape library', 'shape libraries')] : []),
    ...(restored.iconLibrary ? ['your icons'] : []),
    ...(restored.iconPresets ? ['your icon presets'] : []),
    ...(restored.settings ? ['your settings'] : []),
    ...(restored.colorPalette ? ['your recent colors'] : []),
    ...(restored.uiPreferences ? ['your panel layout'] : []),
  ];
  const said =
    brought.length > 0
      ? `Restored ${listOf(brought)}.`
      : success && warnings.length === 0
        ? 'Everything in this backup was here already.'
        : 'Nothing was restored.';
  return trashed > 0 ? `${said} ${countOf(trashed, 'document')} moved to Trash.` : said;
}

/** Settings was closed while it ran, so the page can't say how it went. */
function sayElsewhere(result: RestoreResult): void {
  const { success, warning } = useNotificationStore.getState();
  if (result.success && result.warnings.length === 0) success(whatItDid(result), { title: 'Backup restored' });
  else warning([whatItDid(result), ...result.warnings].join(' '), { title: 'Not everything was restored', duration: 0 });
}

function RestoreOutcome({ result }: { result: RestoreResult }) {
  const { success, warnings } = result;
  // The button is gone and the page got shorter: the keyboard, and the view, go to what happened.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={`backup-result ${success ? 'backup-result-success' : 'backup-result-error'}`}
      role={success ? 'status' : 'alert'}
    >
      {whatItDid(result)}
      {warnings.length > 0 && (
        <ul className="backup-result-warnings">
          {warnings.map((warning, i) => <li key={i}>{warning}</li>)}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Conflict resolution row
// ---------------------------------------------------------------------------

function ConflictRow({
  conflict,
  resolution,
  onResolve,
}: {
  conflict: RestoreConflict;
  resolution: ConflictResolution;
  onResolve: (r: ConflictResolution) => void;
}) {
  return (
    <div className="backup-conflict-item">
      <div>
        <div className="backup-conflict-info">
          <strong>{conflict.incomingName}</strong>
          {conflict.existingName !== conflict.incomingName && (
            <> (existing: {conflict.existingName})</>
          )}
        </div>
        <div className="backup-conflict-type">{conflict.type}</div>
      </div>
      <RichSelect
        className="backup-conflict-select"
        ariaLabel={`${conflict.incomingName}: ${RESOLUTION_ITEMS.find((i) => i.value === resolution)?.label ?? ''}`}
        value={resolution}
        items={RESOLUTION_ITEMS}
        onChange={onResolve}
        align="end"
      />
    </div>
  );
}
