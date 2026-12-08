/**
 * The Storage page (Documents home → Storage).
 *
 * At the top (DSK-310): what the cloud workspace and this device hold, what
 * uses the space, and whether the browser keeps this device's data. Below,
 * folded away, the tools for the images and icons this device keeps in
 * IndexedDB:
 * - List all stored blobs (Images tab)
 * - List and manage icons (Icons tab)
 * - Identify orphaned blobs
 * - Run garbage collection
 * - Delete individual blobs
 * - Upload custom icons
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { X } from 'lucide-react';
import { blobStorage } from '../../storage/BlobStorage';
import { RelayDocumentCache } from '../../storage/RelayDocumentCache';
import { getTrashItems } from '../../storage/TrashStorage';
import { BlobGarbageCollector } from '../../storage/BlobGarbageCollector';
import type { BlobMetadata, GCStats } from '../../storage/BlobTypes';
import { useDeviceStorageStore } from '../../store/deviceStorageStore';
import { useIconLibraryStore, initializeIconLibrary } from '../../store/iconLibraryStore';
import type { IconMetadata } from '../../storage/IconTypes';
import { formatFileSize, formatStorageSize } from '../../utils/byteSize';
import { usePersistenceStore, loadDocumentFromStorage } from '../../store/persistenceStore';
import { deriveBlobReferences } from '../../storage/AssetBundler';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { isRemoteDocument, type DocumentRecord } from '../../types/DocumentRegistry';
import { SyncStatusBadge, type ExtendedSyncState } from '../SyncStatusBadge';
import { confirmDialog } from '../confirm/confirmStore';
import { useNotificationStore } from '../../store/notificationStore';
import { Icon } from '../icons';
import { LargestDocuments, OfflineCopies } from './StorageContents';
import { DeviceStorageSection, WorkspaceStorage, type WorkspaceUsage } from './StorageOverview';
import './StorageSettings.css';

type TabId = 'images' | 'icons';

/** A blob's owning documents + the sync state derived from them (JP-212). */
interface BlobOwnership {
  owners: { id: string; name: string }[];
  /** Trashed documents that reference this blob (JP-293). */
  trashedOwners: { id: string; name: string }[];
  sync: ExtendedSyncState;
}

/**
 * Derive a blob's sync state from the documents that reference it (JP-212): a
 * blob is "synced" (pushed to the relay) when any owning doc is a synced relay
 * document; "local" when only personal docs own it. A non-synced relay state
 * surfaces an asset still in flight.
 */
function deriveBlobSyncState(owners: DocumentRecord[]): ExtendedSyncState {
  const remoteStates = owners.filter(isRemoteDocument).map((r) => r.syncState);
  if (remoteStates.length === 0) return 'local';
  if (remoteStates.includes('synced')) return 'synced';
  if (remoteStates.includes('error')) return 'error';
  if (remoteStates.includes('syncing')) return 'syncing';
  if (remoteStates.includes('pending')) return 'pending';
  return 'synced';
}

export interface StorageSettingsProps {
  /** The signed-in cloud workspace's usage; null when there's no workspace to show. */
  workspace?: WorkspaceUsage | null;
  /** Open a document listed here; without it, the names are plain text. */
  onOpenDocument?: (id: string) => void;
}

export function StorageSettings({ workspace = null, onOpenDocument }: StorageSettingsProps = {}) {
  const [activeTab, setActiveTab] = useState<TabId>('images');
  const [blobs, setBlobs] = useState<BlobMetadata[]>([]);
  // What this device keeps (DSK-310), measured again whenever the files are:
  // one measure, shared with the storage card, so the two can't disagree.
  // After a delete it's measured once more a while later (the store's
  // `measureLater`): Firefox lowers its estimate late.
  const device = useDeviceStorageStore((s) => s.device);
  const remeasureLater = () => useDeviceStorageStore.getState().measureLater();
  const [orphanedBlobs, setOrphanedBlobs] = useState<BlobMetadata[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isCollecting, setIsCollecting] = useState(false);
  const [isRecalculating, setIsRecalculating] = useState(false);
  const [gcResult, setGcResult] = useState<GCStats | null>(null);
  // JP-212: per-blob owning documents + derived sync state.
  const [ownership, setOwnership] = useState<Record<string, BlobOwnership>>({});

  // Icon state
  const [icons, setIcons] = useState<IconMetadata[]>([]);
  const [iconPreviews, setIconPreviews] = useState<Record<string, string>>({});
  const [isLoadingIcons, setIsLoadingIcons] = useState(true);
  const [isUploadingIcon, setIsUploadingIcon] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const getDocumentList = usePersistenceStore((state) => state.getDocumentList);

  const {
    getAllIcons,
    loadIconData,
    uploadIcon,
    deleteIcon,
  } = useIconLibraryStore();

  const loadBlobData = async () => {
    setIsLoading(true);
    // On its own, so a failure below can't leave the overview calculating.
    void useDeviceStorageStore.getState().measure();
    try {
      const gc = new BlobGarbageCollector(blobStorage);
      const [blobList, orphaned] = await Promise.all([
        blobStorage.listAllBlobs(),
        gc.getOrphanedBlobs(),
      ]);

      setBlobs(blobList.sort((a, b) => b.createdAt - a.createdAt));
      const safeOrphans = orphaned.filter((b) => b.usageCount === 0);
      setOrphanedBlobs(safeOrphans);

      // JP-212: map each blob to the documents that reference it, then derive a
      // per-blob sync state from those docs' registry records. Scans the same
      // locally-loadable docs the usage count is built from.
      const registry = useDocumentRegistry.getState();
      const owners: Record<string, { id: string; name: string }[]> = {};
      for (const docMeta of getDocumentList()) {
        const doc = loadDocumentFromStorage(docMeta.id);
        if (!doc) continue;
        const ids = new Set(deriveBlobReferences(doc));
        for (const blobId of ids) {
          (owners[blobId] ??= []).push({ id: docMeta.id, name: docMeta.name });
        }
      }

      // JP-293: blobs are also kept alive by *trashed* documents. Tag those so
      // the UI can show a blob is only reachable through the Trash (and would be
      // freed by emptying it). Trash items carry a snapshotted blobReferences list.
      const trashedOwners: Record<string, { id: string; name: string }[]> = {};
      for (const item of getTrashItems()) {
        for (const blobId of item.blobReferences ?? []) {
          (trashedOwners[blobId] ??= []).push({ id: item.id, name: item.name });
        }
      }

      const info: Record<string, BlobOwnership> = {};
      for (const blobId of new Set([...Object.keys(owners), ...Object.keys(trashedOwners)])) {
        const docs = owners[blobId] ?? [];
        const records = docs
          .map((d) => registry.getRecord(d.id))
          .filter((r): r is DocumentRecord => Boolean(r));
        info[blobId] = {
          owners: docs,
          trashedOwners: trashedOwners[blobId] ?? [],
          sync: deriveBlobSyncState(records),
        };
      }
      setOwnership(info);
    } catch (error) {
      console.error('Failed to load storage data:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const loadIconData2 = useCallback(async () => {
    setIsLoadingIcons(true);
    try {
      await initializeIconLibrary();
      const allIcons = getAllIcons();
      setIcons(allIcons);

      const previews: Record<string, string> = {};
      for (const icon of allIcons) {
        try {
          const iconData = await loadIconData(icon.id);
          if (iconData) {
            previews[icon.id] = iconData.dataUrl;
          }
        } catch {
          // Skip failed previews
        }
      }
      setIconPreviews(previews);
    } catch (error) {
      console.error('Failed to load icons:', error);
    } finally {
      setIsLoadingIcons(false);
    }
  }, [getAllIcons, loadIconData]);

  useEffect(() => {
    loadBlobData();
    loadIconData2();
  }, [loadIconData2]);

  // The app's dialog, not a hand-rolled one (DSK-206): this one had no dialog
  // role, no Escape and no focus handling. It deletes the images it counted.
  const handleCleanupClick = async () => {
    const toDelete = orphanedBlobs;
    if (toDelete.length === 0) return;
    const count = toDelete.length;
    const confirmed = await confirmDialog({
      title: `Delete ${count} orphaned image${count === 1 ? '' : 's'}?`,
      message: `Total: ${formatFileSize(toDelete.reduce((sum, b) => sum + b.size, 0))}`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    setIsCollecting(true);
    setGcResult(null);

    try {
      let bytesFreed = 0;
      let blobsDeleted = 0;

      for (const blob of toDelete) {
        try {
          await blobStorage.deleteBlob(blob.id);
          bytesFreed += blob.size;
          blobsDeleted++;
        } catch (error) {
          console.error('Failed to delete blob:', blob.id, error);
        }
      }

      setGcResult({
        blobsDeleted,
        bytesFreed,
        durationMs: 0,
      });

      await loadBlobData();
      remeasureLater();
      setTimeout(() => setGcResult(null), 5000);
    } catch (error) {
      console.error('Cleanup failed:', error);
      useNotificationStore.getState().error('The cleanup did not finish.');
    } finally {
      setIsCollecting(false);
    }
  };

  const handleRecalculateUsage = async () => {
    setIsRecalculating(true);
    try {
      const allBlobs = await blobStorage.listAllBlobs();
      const usageCounts: Record<string, number> = {};
      for (const blob of allBlobs) {
        usageCounts[blob.id] = 0;
      }

      const documents = getDocumentList();
      for (const docMeta of documents) {
        try {
          const doc = loadDocumentFromStorage(docMeta.id);
          if (doc) {
            const allBlobIds = deriveBlobReferences(doc);
            for (const blobId of allBlobIds) {
              if (usageCounts[blobId] !== undefined) {
                usageCounts[blobId]++;
              }
            }
          }
        } catch (error) {
          console.error('Failed to scan document:', docMeta.id, error);
        }
      }

      // A workspace document kept for offline use needs its files too.
      for (const blobId of (await RelayDocumentCache.blobReferences()) ?? []) {
        if (usageCounts[blobId] === 0) usageCounts[blobId] = 1;
      }

      for (const [blobId, count] of Object.entries(usageCounts)) {
        await blobStorage.setUsageCount(blobId, count);
      }

      await loadBlobData();
    } catch (error) {
      console.error('Recalculate failed:', error);
      useNotificationStore.getState().error('Image use could not be recounted.');
    } finally {
      setIsRecalculating(false);
    }
  };

  // The app's dialog and notifications, not the browser's (DSK-206). "May": a
  // cloud document can download the image again (JP-129).
  const handleDeleteBlob = async (blobId: string, name: string) => {
    const confirmed = await confirmDialog({
      title: `Delete the image “${name}”?`,
      message: 'Documents that use it may no longer show it.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    try {
      await blobStorage.deleteBlob(blobId);
      await loadBlobData();
      remeasureLater();
    } catch (error) {
      console.error('Failed to delete blob:', error);
      useNotificationStore.getState().error(`“${name}” was not deleted.`);
    }
  };

  const handleDeleteIcon = async (iconId: string, name: string) => {
    const confirmed = await confirmDialog({
      title: `Delete the icon “${name}”?`,
      message: 'Shapes that use it will no longer show it.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;

    try {
      await deleteIcon(iconId);
      // An icon's image is listed under Images too, and goes with it.
      await Promise.all([loadIconData2(), loadBlobData()]);
      remeasureLater();
    } catch (error) {
      console.error('Failed to delete icon:', error);
      useNotificationStore.getState().error(`The icon “${name}” was not deleted.`);
    }
  };

  const handleUploadIconClick = () => {
    fileInputRef.current?.click();
  };

  const handleIconFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    e.target.value = '';

    if (!file.type.includes('svg')) {
      useNotificationStore.getState().warning('Icons must be SVG files.');
      return;
    }

    setIsUploadingIcon(true);

    try {
      const result = await uploadIcon(file, file.name);
      if (!result.success) {
        useNotificationStore
          .getState()
          .error(result.error ? `The icon was not added: ${result.error}` : 'The icon was not added.');
        return;
      }
      // The new icon's image is listed under Images too.
      await Promise.all([loadIconData2(), loadBlobData()]);
    } catch (error) {
      console.error('Failed to upload icon:', error);
      useNotificationStore.getState().error('The icon was not added.');
    } finally {
      setIsUploadingIcon(false);
    }
  };

  const formatDate = (timestamp: number) => {
    return new Date(timestamp).toLocaleString();
  };

  const imagesBytes = blobs.reduce((sum, b) => sum + b.size, 0);
  const customIconCount = icons.filter((i) => i.type === 'custom').length;
  const builtinIconCount = icons.filter((i) => i.type === 'builtin').length;

  return (
    <div className="storage-settings">
      <h3 className="settings-section-title">Storage</h3>

      <div className="storage-overview">
        {workspace && (
          <WorkspaceStorage workspace={workspace}>
            <LargestDocuments onOpen={onOpenDocument} />
          </WorkspaceStorage>
        )}
        <DeviceStorageSection device={device}>
          <OfflineCopies onRemoved={() => void loadBlobData()} />
        </DeviceStorageSection>
      </div>

      {/* The tools for the images and icons kept here, folded away (DSK-310):
          they were the whole page, and answered none of its questions. */}
      <details className="storage-advanced">
        <summary className="storage-advanced__summary">Manage files and icons on this device</summary>

      {/* Tabs */}
      <div className="storage-tabs">
        <button
          className={`storage-tab ${activeTab === 'images' ? 'active' : ''}`}
          onClick={() => setActiveTab('images')}
        >
          Files ({blobs.length})
        </button>
        <button
          className={`storage-tab ${activeTab === 'icons' ? 'active' : ''}`}
          onClick={() => setActiveTab('icons')}
        >
          Icons ({icons.length})
        </button>
      </div>

      {/* Images Tab */}
      {activeTab === 'images' && (
        <>
          {/* What the images take, not a second "used" figure: the overview
              above has the device's total (DSK-310). */}
          <div className="storage-stats">
            <div className="storage-stat-item">
              <span className="storage-stat-label">Files:</span>
              <span className="storage-stat-value">{formatStorageSize(imagesBytes)}</span>
            </div>
            {orphanedBlobs.length > 0 && (
              <div className="storage-stat-item storage-stat-warning">
                <span className="storage-stat-label">Orphaned:</span>
                <span className="storage-stat-value">{orphanedBlobs.length}</span>
              </div>
            )}
          </div>

          {/* Actions */}
          <div className="storage-actions">
            <button
              className="storage-btn"
              onClick={handleRecalculateUsage}
              disabled={isRecalculating || isLoading}
            >
              {isRecalculating ? 'Scanning...' : 'Recalculate Usage'}
            </button>
            <button
              className="storage-btn storage-btn-primary"
              onClick={handleCleanupClick}
              disabled={isCollecting || orphanedBlobs.length === 0}
            >
              {isCollecting ? 'Cleaning...' : `Clean Up${orphanedBlobs.length > 0 ? ` (${orphanedBlobs.length})` : ''}`}
            </button>
            {gcResult && (
              <span className="storage-gc-result">
                Freed {formatFileSize(gcResult.bytesFreed)} ({gcResult.blobsDeleted} image
                {gcResult.blobsDeleted !== 1 ? 's' : ''})
              </span>
            )}
          </div>

          {/* Blob list */}
          <div className="storage-list-container">
            {isLoading ? (
              <div className="storage-empty">Loading...</div>
            ) : blobs.length === 0 ? (
              <div className="storage-empty">No files stored</div>
            ) : (
              <div className="storage-card-list">
                {blobs.map((blob) => {
                  const isIcon = blob.type === 'image/svg+xml';
                  const own = ownership[blob.id];
                  const owners = own?.owners ?? [];
                  const trashedOwners = own?.trashedOwners ?? [];
                  // Held alive only by the Trash → reclaimable by emptying it.
                  const trashOnly = owners.length === 0 && trashedOwners.length > 0;
                  return (
                    <div key={blob.id} className="storage-card">
                      <div className="storage-card__body">
                        <div className="storage-card__name-row">
                          <span className="storage-card__name" title={blob.name}>
                            {blob.name}
                          </span>
                          {isIcon && <span className="storage-icon-tag">Icon</span>}
                        </div>
                        <div className="storage-card__meta">
                          <span className="storage-card__type">{blob.type.replace('image/', '')}</span>
                          <span className="storage-card__sep" aria-hidden="true">·</span>
                          <span>{formatFileSize(blob.size)}</span>
                          <span className="storage-card__sep" aria-hidden="true">·</span>
                          <span title={formatDate(blob.createdAt)}>
                            {new Date(blob.createdAt).toLocaleDateString()}
                          </span>
                          <span className="storage-card__usage">
                            {blob.usageCount === 0 ? (
                              <span className={`storage-orphan-badge ${isIcon ? 'protected' : ''}`}>
                                {isIcon ? 'Protected' : 'Orphaned'}
                              </span>
                            ) : trashOnly ? (
                              <span
                                className="storage-orphan-badge storage-trash-badge"
                                title={`Only referenced from the Trash: ${trashedOwners
                                  .map((o) => o.name)
                                  .join(', ')}. Emptying the Trash frees this.`}
                              >
                                In Trash
                              </span>
                            ) : (
                              <span
                                className="storage-usage-cell"
                                title={
                                  owners.length
                                    ? `Used by: ${owners.map((o) => o.name).join(', ')}`
                                    : `${blob.usageCount} document(s)`
                                }
                              >
                                <SyncStatusBadge state={own?.sync ?? 'local'} size="small" />
                                <span className="storage-usage-docs">
                                  {owners.length === 1
                                    ? (owners[0]?.name ?? '1 doc')
                                    : `${blob.usageCount} docs`}
                                </span>
                              </span>
                            )}
                          </span>
                        </div>
                      </div>
                      <div className="storage-card__actions">
                        <button
                          className="storage-delete-btn"
                          onClick={() => handleDeleteBlob(blob.id, blob.name)}
                          aria-label={`Delete ${blob.name}`}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {/* Icons Tab */}
      {activeTab === 'icons' && (
        <>
          {/* Icon stats */}
          <div className="storage-stats">
            <div className="storage-stat-item">
              <span className="storage-stat-label">Built-in:</span>
              <span className="storage-stat-value">{builtinIconCount}</span>
            </div>
            <div className="storage-stat-item">
              <span className="storage-stat-label">Custom:</span>
              <span className="storage-stat-value">{customIconCount}</span>
            </div>
          </div>

          {/* Upload button */}
          <div className="storage-actions">
            <button
              className="storage-btn storage-btn-primary"
              onClick={handleUploadIconClick}
              disabled={isUploadingIcon}
            >
              {isUploadingIcon ? 'Uploading...' : 'Upload SVG Icon'}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".svg,image/svg+xml"
              onChange={handleIconFileChange}
              style={{ display: 'none' }}
            />
          </div>

          {/* Icon grid */}
          <div className="storage-list-container">
            {isLoadingIcons ? (
              <div className="storage-empty">Loading...</div>
            ) : icons.length === 0 ? (
              <div className="storage-empty">No icons available</div>
            ) : (
              <div className="storage-icon-grid">
                {icons.map((icon) => (
                  <div key={icon.id} className="storage-icon-item">
                    <div className="storage-icon-preview" title={icon.name}>
                      {iconPreviews[icon.id] ? (
                        <img
                          src={iconPreviews[icon.id]}
                          alt={icon.name}
                          className="storage-icon-image"
                        />
                      ) : (
                        <div className="storage-icon-placeholder">?</div>
                      )}
                    </div>
                    <div className="storage-icon-info">
                      <span className="storage-icon-name" title={icon.name}>
                        {icon.name}
                      </span>
                      <span className={`storage-icon-type ${icon.type}`}>
                        {icon.type}
                      </span>
                    </div>
                    {icon.type === 'custom' && (
                      <button
                        className="storage-icon-delete"
                        onClick={() => handleDeleteIcon(icon.id, icon.name)}
                        title="Delete icon"
                        aria-label={`Delete the icon ${icon.name}`}
                      >
                        <Icon icon={X} size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
      </details>
    </div>
  );
}
