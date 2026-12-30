/**
 * DocumentList — presentational document grid/list fed by `useDocumentBrowserModel`.
 *
 * Renders the card area (flat list, collection-grouped sections, or empty
 * state) plus the multi-select `SelectionBar`. No document logic of its own —
 * every action comes from the model. Shared by the legacy Settings-tab
 * `DocumentBrowser` chrome and the first-class `DocumentsHome` surface (JP-218).
 */

import { useCallback, useState } from 'react';
import {
  ChevronDown,
  Cloud,
  Download,
  FilePlus2,
  FolderInput,
  FolderOpen,
  HardDrive,
  Tags,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { DocumentCard } from '../DocumentCard';
import { TagEditorPopover } from '../TagEditorPopover';
import {
  DropdownMenu,
  menuAction,
  menuHeading,
  menuNote,
  MENU_SEPARATOR,
  type DropdownMenuEntry,
} from '../components/DropdownMenu';
import { VersionHistoryPanel } from '../VersionHistoryPanel';
import { openAccessPanel } from '../access/accessPanelStore';
import { CollectionActionsMenu } from './CollectionActionsMenu';
import { isWorkspaceCollection, type Collection } from '../../store/collectionStore';
import { mayMoveDocument } from '../../store/collectionSync';
import { useBreakpoint } from '../layout/useBreakpoint';
import type { DocumentBrowserView } from '../../store/uiPreferencesStore';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import { useMovingToTrashStore } from '../../store/movingToTrash';
import {
  canDelete,
  canEdit,
  canManagePermissions,
  canPublishToRelay,
  canMoveToPersonal,
  type DocumentBrowserModel,
} from './useDocumentBrowserModel';
// The `.document-browser__*` styles this list renders (cards, sections,
// selection bar) — owned here now that the legacy DocumentBrowser chrome is gone.
import './DocumentBrowser.css';

interface DocumentListProps {
  model: DocumentBrowserModel;
  /** Compact card layout for narrow sidebar usage. */
  compact?: boolean;
  /** Called after a document is opened (e.g. so a host surface can leave the browser). */
  onOpened?: (id: string) => void;
}

export function DocumentList({ model, compact = false, onOpened }: DocumentListProps) {
  const {
    documentList,
    groupedSections,
    view,
    searchQuery,
    filterMode,
    collapsedMap,
    toggleCollapsed,
    handleRenameCollection,
    handleDeleteCollection,
    handleRecolor,
    collections,
    chosenCollection,
    workspaceName,
    mayChangeWorkspaceCollections,
    assignments,
    handleAssignToCollection,
    handleAssignNewCollectionFor,
    accentByDoc,
    currentDocumentId,
    selectedIds,
    hasSelection,
    isAvailableOffline,
    offlineStatuses,
    offlineProgress,
    handleMakeAvailableOffline,
    handleOpen,
    handleSelectToggle,
    currentUser,
    handleDelete,
    handlePermanentDelete,
    handleRename,
    cloudSignedIn,
    relaySessionUsable,
    handlePublishToRelay,
    handleMoveToPersonal,
    allTags,
    handleSetTags,
    setSearchQuery,
  } = model;
  // Documents on their way to Trash: Trash keeps the copy taken when the move
  // began, so a new name or tags now would be lost.
  const movingToTrash = useMovingToTrashStore((state) => state.moving);

  // Chip click IS the tag filter: fill `#tag` into the search box (JP-388).
  const handleTagClick = useCallback(
    (tag: string) => setSearchQuery('#' + tag),
    [setSearchQuery],
  );

  const cardMode: 'compact' | 'full' | 'grid' =
    view === 'grid' ? 'grid' : compact ? 'compact' : 'full';
  // Read once for the whole list rather than per card (DSK-196).
  const { isTouch } = useBreakpoint();

  // JP-185 version history — opened from a cloud doc's card; rendered here so
  // it works in both browser chromes (Settings + DocumentsHome).
  const [versionHistoryDocId, setVersionHistoryDocId] = useState<string | null>(null);
  const versionHistoryDoc = versionHistoryDocId
    ? documentList.find((r) => r.id === versionHistoryDocId)
    : undefined;

  const onOpen = async (id: string) => {
    if (await handleOpen(id)) onOpened?.(id);
  };

  const renderCard = (record: DocumentRecord) => {
    const accent = accentByDoc.get(record.id);
    // Its name and tags change only while it can be edited, and isn't moving
    // to Trash.
    const editable = canEdit(record, currentUser?.id, currentUser?.role) && movingToTrash[record.id] !== true;
    const movable = mayMoveDocument(record) && movingToTrash[record.id] !== true;
    // Tag edits (JP-388): local docs always; workspace docs only with a usable
    // relay session; cached (offline-only) docs are read-only for tags —
    // offline tag-queueing is deliberately out of scope for this slice.
    const canTag = editable && (record.type === 'local' || (record.type === 'remote' && relaySessionUsable));
    return (
      <DocumentCard
        key={record.id}
        record={record}
        isActive={record.id === currentDocumentId}
        isSelected={selectedIds.has(record.id)}
        showSelectionCheckbox={hasSelection}
        isOfflineAvailable={record.type === 'remote' && isAvailableOffline(record.id)}
        onOpen={onOpen}
        onSelectToggle={handleSelectToggle}
        onDelete={canDelete(record, currentUser?.id, currentUser?.role) ? handleDelete : undefined}
        onPermanentDelete={
          canDelete(record, currentUser?.id, currentUser?.role) ? handlePermanentDelete : undefined
        }
        onRename={editable ? handleRename : undefined}
        onEditPermissions={
          canManagePermissions(record, cloudSignedIn, currentUser?.id, currentUser?.role)
            ? (id: string) => openAccessPanel({ scope: 'document', documentId: id })
            : undefined
        }
        // Version history needs edit access, as on the relay (DSK-268).
        onViewBackups={
          record.type !== 'local' && relaySessionUsable && canEdit(record, currentUser?.id, currentUser?.role)
            ? setVersionHistoryDocId
            : undefined
        }
        onPublishToRelay={canPublishToRelay(record, relaySessionUsable, currentUser?.role) ? handlePublishToRelay : undefined}
        onMoveToPersonal={canMoveToPersonal(record, relaySessionUsable, currentUser?.id, currentUser?.role) ? handleMoveToPersonal : undefined}
        collectionAccent={accent}
        collections={collections}
        currentCollectionId={assignments[record.id] ?? null}
        collectionsNote={record.type === 'local' ? undefined : workspaceCollectionsNote(model)}
        onAssignCollection={movable ? handleAssignToCollection : undefined}
        onCreateCollectionFor={
          movable && (record.type === 'local' || mayChangeWorkspaceCollections) ? handleAssignNewCollectionFor : undefined
        }
        connectedRelayAddress={model.connectedRelayAddress}
        offlineStatus={offlineStatuses.get(record.id)}
        offlineProgress={offlineProgress.get(record.id) ?? null}
        onMakeAvailableOffline={record.type !== 'local' ? handleMakeAvailableOffline : undefined}
        onSetTags={canTag ? handleSetTags : undefined}
        onTagClick={handleTagClick}
        tagSuggestions={allTags}
        mode={cardMode}
        touch={isTouch}
      />
    );
  };

  return (
    <>
    {/* The grid track lives on whichever element actually holds the cards. When
        grouping is on that's each section's body, and putting it here as well
        made the *sections* grid items — collections laid out side by side as
        columns instead of stacking (JP-477). */}
    <div
      className={`document-browser__list ${
        view === 'grid' && !groupedSections ? 'document-browser__list--grid' : ''
      }`}
    >
      {documentList.length === 0 ? (
        <div className="document-browser__empty">
          {searchQuery ? (
            <>
              <p>No documents match “{searchQuery}”.</p>
              <button
                className="document-browser__empty-clear"
                onClick={() => setSearchQuery('')}
              >
                Clear search
              </button>
            </>
          ) : chosenCollection ? (
            <>
              <span className="document-browser__empty-ico" aria-hidden="true">
                <FolderOpen size={22} />
              </span>
              <p>This collection is empty.</p>
              {(!isWorkspaceCollection(chosenCollection) || mayChangeWorkspaceCollections) && (
                <span className="document-browser__empty-sub">
                  Use a document&apos;s “Move to collection” action to file it here.
                </span>
              )}
            </>
          ) : filterMode === 'shared' ? (
            <>
              <span className="document-browser__empty-ico" aria-hidden="true">
                <UsersRound size={22} />
              </span>
              <p>Nothing shared with you yet.</p>
              <span className="document-browser__empty-sub">
                Documents teammates share with you appear here.
              </span>
            </>
          ) : filterMode !== 'all' ? (
            <p>No {filterMode === 'local' ? 'personal' : filterMode} documents.</p>
          ) : (
            <>
              <span className="document-browser__empty-ico" aria-hidden="true">
                <FilePlus2 size={22} />
              </span>
              <p>Create your first document.</p>
              <span className="document-browser__empty-sub">
                Start from scratch, or import an existing .docushark file.
              </span>
              <div className="document-browser__empty-actions">
                <button
                  className="document-browser__empty-cta"
                  onClick={() => {
                    model.handleNewDocument();
                    onOpened?.('new');
                  }}
                >
                  <FilePlus2 size={14} aria-hidden="true" /> New document
                </button>
                <button
                  className="document-browser__empty-clear"
                  onClick={model.handleImport}
                >
                  Import
                </button>
              </div>
            </>
          )}
        </div>
      ) : groupedSections ? (
        // The model only emits sections that hold documents, so there's no
        // empty-section case to filter out here.
        groupedSections.map(({ key, collection, docs }) => {
          const collapsed = collapsedMap[key] === true;
          return (
            <CollectionSection
              key={key}
              collection={collection}
              docs={docs}
              collapsed={collapsed}
              onToggle={() => toggleCollapsed(key)}
              view={view}
              renderCard={renderCard}
              workspaceName={workspaceName}
              actions={
                collection && (!isWorkspaceCollection(collection) || mayChangeWorkspaceCollections) ? (
                  <CollectionActionsMenu
                    collection={collection}
                    onRename={handleRenameCollection}
                    onDelete={(deleted) => void handleDeleteCollection(deleted)}
                    onRecolor={handleRecolor}
                  />
                ) : null
              }
            />
          );
        })
      ) : (
        documentList.map((record) => renderCard(record))
      )}
    </div>
      {versionHistoryDocId && (
        <VersionHistoryPanel
          docId={versionHistoryDocId}
          docName={versionHistoryDoc?.name ?? 'Document'}
          onClose={() => setVersionHistoryDocId(null)}
          // Open the restored copy, as opening a document from here does (DSK-272).
          onRestored={onOpen}
        />
      )}
    </>
  );
}

/** What to say, where a workspace's collections would be offered, while they aren't known. */
function workspaceCollectionsNote({ collectionsStatus, canReachWorkspace }: DocumentBrowserModel): string | undefined {
  if (collectionsStatus === 'known') return undefined;
  return collectionsStatus === 'loading' && canReachWorkspace
    ? 'Loading the workspace’s collections…'
    : 'The workspace’s collections couldn’t be loaded.';
}

/**
 * SelectionBar — bulk-action affordance shown when documents are multi-selected.
 * Sticky at the top of the scrolling content area so bulk actions stay in
 * reach while scrolling a long selection. Left group = selection state
 * (count / Select all / Clear); right group = actions, with the destructive
 * one separated. On compact viewports the action labels collapse to icons.
 */
export function SelectionBar({ model }: { model: DocumentBrowserModel }) {
  const {
    documentList,
    selectedIds,
    selectedToMove,
    collections,
    assignments,
    workspaceName,
    mayChangeWorkspaceCollections,
    allTags,
    handleBulkAssign,
    handleBulkAssignNewCollection,
    handleBulkAddTags,
    handleBulkExport,
    handleBulkDelete,
    handleSelectAll,
    clearSelection,
  } = model;

  const allSelected = selectedIds.size >= documentList.length;

  // Bulk tagging (JP-388): the popover's chip list is "tags added in this
  // session" — each newly-entered tag is APPENDED to every selected editable
  // doc immediately; removing a chip only stops future adds (it never
  // un-tags). Anchored to the Tags button.
  const [bulkTagAnchor, setBulkTagAnchor] = useState<{
    top: number;
    bottom: number;
    left: number;
    right: number;
  } | null>(null);
  const [bulkTags, setBulkTags] = useState<string[]>([]);
  const closeBulkTags = useCallback(() => {
    setBulkTagAnchor(null);
    setBulkTags([]);
  }, []);

  // The collections that fit some of the selection: the workspace's for its
  // documents, and this device's for those that are only here.
  const assignEntries: DropdownMenuEntry[] = [];
  const offer = (heading: string, fitting: Collection[], note?: string) =>
    assignEntries.push(
      ...(fitting.length > 0 || note ? [menuHeading(heading)] : []),
      ...fitting.map((c) =>
        menuAction({
          id: `collection-${c.id}`,
          label: c.name,
          title: c.name,
          swatchColor: c.color ?? null,
          onSelect: () => handleBulkAssign(c.id),
        }),
      ),
      ...(note ? [menuNote(note)] : []),
    );
  const hasTheirs = selectedToMove.some((d) => d.type !== 'local');
  const hasMine = selectedToMove.some((d) => d.type === 'local');
  if (hasTheirs) offer(workspaceName ?? 'Cloud workspace', collections.filter(isWorkspaceCollection), workspaceCollectionsNote(model));
  if (hasMine) offer('This device', collections.filter((c) => !isWorkspaceCollection(c)));
  if (selectedToMove.some((d) => assignments[d.id] !== undefined)) {
    if (assignEntries.length > 0) assignEntries.push(MENU_SEPARATOR);
    assignEntries.push(
      menuAction({ id: 'collection-remove', label: 'Remove from collection', onSelect: () => handleBulkAssign(null) }),
    );
  }
  if (hasMine || (hasTheirs && mayChangeWorkspaceCollections)) {
    if (assignEntries.length > 0) assignEntries.push(MENU_SEPARATOR);
    assignEntries.push(
      menuAction({ id: 'collection-new', label: '+ New collection…', onSelect: () => void handleBulkAssignNewCollection() }),
    );
  }

  return (
    <div className="document-browser__selection-bar">
      <div className="document-browser__selection-state">
        <span className="document-browser__selection-count">{selectedIds.size} selected</span>
        {!allSelected && (
          <button className="document-browser__selection-link" onClick={handleSelectAll}>
            Select all ({documentList.length})
          </button>
        )}
        <button className="document-browser__selection-link" onClick={clearSelection}>
          Clear
        </button>
      </div>
      <div className="document-browser__selection-actions">
        {assignEntries.length > 0 && (
          <DropdownMenu
            trigger={
              <>
                <FolderInput size={14} aria-hidden="true" />
                <span className="document-browser__bulk-label">Add to collection</span>
                <ChevronDown size={12} aria-hidden="true" />
              </>
            }
            triggerClassName="document-browser__bulk-btn"
            triggerTitle="Add to collection"
            entries={assignEntries}
            align="left"
          />
        )}
        <button
          className="document-browser__bulk-btn"
          title="Add tags"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setBulkTagAnchor({
              top: rect.top,
              bottom: rect.bottom,
              left: rect.left,
              right: rect.right,
            });
          }}
        >
          <Tags size={14} aria-hidden="true" />
          <span className="document-browser__bulk-label">Add tags</span>
        </button>
        {bulkTagAnchor && (
          <TagEditorPopover
            tags={bulkTags}
            suggestions={allTags}
            anchor={bulkTagAnchor}
            onCommit={(next) => {
              const added = next.filter((t) => !bulkTags.includes(t));
              setBulkTags(next);
              if (added.length > 0) void handleBulkAddTags(added);
            }}
            onClose={closeBulkTags}
          />
        )}
        <button className="document-browser__bulk-btn" onClick={handleBulkExport} title="Export">
          <Download size={14} aria-hidden="true" />
          <span className="document-browser__bulk-label">Export</span>
        </button>
        <span className="document-browser__selection-sep" aria-hidden="true" />
        <button
          className="document-browser__bulk-btn document-browser__bulk-btn--danger"
          onClick={handleBulkDelete}
          title="Delete"
        >
          <Trash2 size={14} aria-hidden="true" />
          <span className="document-browser__bulk-label">Delete</span>
        </button>
      </div>
    </div>
  );
}

interface CollectionSectionProps {
  collection: Collection | null;
  docs: DocumentRecord[];
  collapsed: boolean;
  view: DocumentBrowserView;
  onToggle: () => void;
  renderCard: (record: DocumentRecord) => React.ReactNode;
  workspaceName: string | null;
  /** The collection's actions menu, for one they can change. */
  actions: React.ReactNode;
}

function CollectionSection({
  collection,
  docs,
  collapsed,
  view,
  onToggle,
  renderCard,
  workspaceName,
  actions,
}: CollectionSectionProps) {
  const isTheirs = collection !== null && isWorkspaceCollection(collection);
  const PlaceIcon = isTheirs ? Cloud : HardDrive;
  const place = isTheirs ? `In ${workspaceName ?? 'the workspace'}` : 'On this device';
  return (
    <div className="document-browser__section">
      <div className="document-browser__section-header">
        <button
          className="document-browser__section-toggle"
          onClick={onToggle}
          aria-expanded={!collapsed}
        >
          <ChevronDown
            className={`document-browser__caret ${collapsed ? 'document-browser__caret--collapsed' : ''}`}
            size={14}
            aria-hidden="true"
          />
          {/* The unassigned section has neither. */}
          {collection && (
            <>
              <span className="document-browser__section-swatch" style={{ backgroundColor: collection.color }} />
              <span className="document-browser__section-place" role="img" title={place} aria-label={place}>
                <PlaceIcon size={13} aria-hidden="true" />
              </span>
            </>
          )}
          <span className="document-browser__section-title" title={collection?.name}>
            {collection?.name ?? 'Unassigned'}
          </span>
          <span className="document-browser__section-count">{docs.length}</span>
        </button>
        {actions}
      </div>
      {!collapsed && (
        <div
          className={`document-browser__section-body ${view === 'grid' ? 'document-browser__section-body--grid' : ''}`}
        >
          {docs.map((d) => renderCard(d))}
        </div>
      )}
    </div>
  );
}
