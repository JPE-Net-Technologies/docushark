/**
 * The sidebar's Collections: the workspace's, under its name, and this device's,
 * under theirs. Two workspaces and a device can each have a "Specs", so whose
 * one is has to be said. For somebody signed out there's only the device's, in a
 * plain list.
 */

import { useId, useRef, type ReactNode } from 'react';
import { Cloud, FolderPlus, HardDrive } from 'lucide-react';
import { isWorkspaceCollection, type Collection } from '../../store/collectionStore';
import { openCloudSignIn } from '../cloud/cloudSignInStore';
import { CollectionActionsMenu } from '../settings/CollectionActionsMenu';
import type { DocumentBrowserModel } from '../settings/useDocumentBrowserModel';

interface RailCollectionsProps {
  model: DocumentBrowserModel;
  signedIn: boolean;
  /** The collection whose documents are on screen. */
  shownId: string | null;
  onSelect: (id: string) => void;
}

export function RailCollections({ model, signedIn, shownId, onSelect }: RailCollectionsProps) {
  const theirs = model.collections.filter(isWorkspaceCollection);
  const mine = model.collections.filter((c) => !isWorkspaceCollection(c));

  const add = useRef<HTMLButtonElement>(null);
  const remove = async (collection: Collection) => {
    // Its row goes, and the keyboard's place with it. The list stays where it's scrolled to.
    if (await model.handleDeleteCollection(collection)) add.current?.focus({ preventScroll: true });
  };

  const create = async () => {
    const id = await model.handleCreateCollection();
    if (id) onSelect(id);
  };

  const row = (collection: Collection, icon?: ReactNode) => (
    <div key={collection.id} className="dh-collection-row">
      <button
        className={`dh-nav-item dh-collection${shownId === collection.id ? ' dh-nav-item--on' : ''}`}
        onClick={() => onSelect(collection.id)}
        aria-current={shownId === collection.id ? 'page' : undefined}
      >
        <span className="dh-collection-dot" style={{ backgroundColor: collection.color }} />
        {icon}
        <span className="dh-nav-label" title={collection.name}>
          {collection.name}
        </span>
        <span className="dh-nav-count">{model.collectionCounts[collection.id] ?? 0}</span>
      </button>
      {(!isWorkspaceCollection(collection) || model.mayChangeWorkspaceCollections) && (
        <CollectionActionsMenu
          collection={collection}
          onRename={model.handleRenameCollection}
          onDelete={(deleted) => void remove(deleted)}
          onRecolor={model.handleRecolor}
        />
      )}
    </div>
  );

  return (
    <>
      <div className="dh-nav-section dh-nav-section--with-action">
        <span>Collections</span>
        <button ref={add} className="dh-nav-add" onClick={() => void create()} title="New collection" aria-label="New collection">
          <FolderPlus size={14} aria-hidden="true" />
        </button>
      </div>
      {/* A session that has lapsed still has the workspace's documents, and its collections. */}
      {signedIn || theirs.length > 0 ? (
        <>
          <Place
            name={model.workspaceName ?? 'Cloud workspace'}
            icon={<Cloud size={13} aria-hidden="true" />}
            meaning="Everyone in this workspace sees these"
          >
            {theirs.map((c) => row(c))}
            <WorkspaceNote model={model} isEmpty={theirs.length === 0} />
          </Place>
          {mine.length > 0 && (
            <Place name="This device" icon={<HardDrive size={13} aria-hidden="true" />} meaning="Only on this device">
              {mine.map((c) => row(c))}
            </Place>
          )}
        </>
      ) : mine.length > 0 ? (
        mine.map((c) =>
          row(
            c,
            <span className="dh-collection-place" title="Only on this device" aria-hidden="true">
              <HardDrive size={13} />
            </span>,
          ),
        )
      ) : (
        <div className="dh-nav-empty">No collections yet</div>
      )}
    </>
  );
}

/** One place's collections, under its name. */
function Place({ name, icon, meaning, children }: { name: string; icon: ReactNode; meaning: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="dh-place" role="group" aria-labelledby={id}>
      <div className="dh-place-heading">
        <span className="dh-collection-place" role="img" title={meaning} aria-label={meaning}>
          {icon}
        </span>
        <span className="dh-place-name" id={id} title={name}>
          {name}
        </span>
      </div>
      {children}
    </div>
  );
}

/** What there is to say of the workspace's besides themselves: that there are none, or that it isn't known yet. */
function WorkspaceNote({ model, isEmpty }: { model: DocumentBrowserModel; isEmpty: boolean }) {
  const { collectionsStatus: status, canReachWorkspace, handleRetryCollections } = model;
  if (status === 'known') return isEmpty ? <div className="dh-nav-empty">No collections yet</div> : null;
  const isLoading = status === 'loading' && canReachWorkspace;
  return (
    <div className="dh-nav-empty">
      <span role="status">
        {isLoading ? 'Loading…' : canReachWorkspace ? 'These couldn’t be loaded.' : 'Sign in again to see these.'}
      </span>
      {!isLoading && (
        <button className="dh-nav-empty-action" onClick={canReachWorkspace ? handleRetryCollections : openCloudSignIn}>
          {canReachWorkspace ? 'Try again' : 'Sign in'}
        </button>
      )}
    </div>
  );
}
