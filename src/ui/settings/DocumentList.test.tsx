/**
 * DocumentList — guards the collection-management surface stays wired (JP-365).
 * When grouped by collection, each section's ⋯ menu must invoke the model's
 * rename / delete handlers. (The Group control that flips on grouping lives in
 * DocumentsHome; here we feed `groupedSections` directly.) And that a card, a
 * section and a selection offer only what the workspace would accept.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import { setMovingToTrash, useMovingToTrashStore } from '../../store/movingToTrash';
import { DocumentList, SelectionBar } from './DocumentList';

// The cards' props, to read what each was offered. No other test here renders one.
const cards = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../DocumentCard', async (importOriginal) => {
  const original = await importOriginal<typeof import('../DocumentCard')>();
  return {
    ...original,
    DocumentCard: (props: Record<string, unknown>) => {
      cards.push(props);
      return null;
    },
  };
});
import type { DocumentBrowserModel } from './useDocumentBrowserModel';
import type { Collection } from '../../store/collectionStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import type { DocumentRecord } from '../../types/DocumentRegistry';

const collection: Collection = { id: 'c1', name: 'Work', order: 0, createdAt: 0 };
const shared: Collection = { id: 'w1', name: 'Specs', order: 0, createdAt: 0, scope: 'workspace' };
/** A document only on this device, or one of the workspace's that they may change or only view. */
const doc = (id: string, permission?: 'editor' | 'viewer') =>
  ({ id, name: id, type: permission ? 'remote' : 'local', permission, pageCount: 1, createdAt: 0, modifiedAt: 0 }) as DocumentRecord;

function stubModel(over: Partial<DocumentBrowserModel> = {}): DocumentBrowserModel {
  return {
    // Non-empty so the list (not the empty state) renders; not iterated in the
    // grouped branch, so a placeholder record is fine.
    documentList: [{ type: 'local', id: 'l1', name: 'Doc', pageCount: 1, createdAt: 0, modifiedAt: 0 }],
    groupedSections: [{ key: 'c1', collection, docs: [] }],
    view: 'list',
    searchQuery: '',
    filterMode: 'all',
    collapsedMap: {},
    toggleCollapsed: vi.fn(),
    collectionsStatus: 'known',
    workspaceName: 'Harbour Survey',
    canReachWorkspace: true,
    mayChangeWorkspaceCollections: true,
    chosenCollection: null,
    handleRenameCollection: vi.fn(),
    handleDeleteCollection: vi.fn(),
    handleRecolor: vi.fn(),
    ...over,
  } as unknown as DocumentBrowserModel;
}

describe('DocumentList — collection management menu', () => {
  beforeEach(() => cleanup());

  it('renders the collection section header', () => {
    render(<DocumentList model={stubModel()} />);
    expect(screen.getByText('Work')).toBeTruthy();
  });

  it('invokes handleDeleteCollection with the collection', () => {
    const handleDeleteCollection = vi.fn();
    render(<DocumentList model={stubModel({ handleDeleteCollection })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Collection actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete collection…' }));
    expect(handleDeleteCollection).toHaveBeenCalledWith(collection);
  });

  it('invokes handleRenameCollection with the collection', () => {
    const handleRenameCollection = vi.fn();
    render(<DocumentList model={stubModel({ handleRenameCollection })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Collection actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(handleRenameCollection).toHaveBeenCalledWith(collection);
  });

  it('says where each section’s collection lives, and offers to change the workspace’s only to who may', () => {
    const sections = [
      { key: 'w1', collection: shared, docs: [] },
      { key: 'c1', collection, docs: [] },
    ];
    const { rerender } = render(<DocumentList model={stubModel({ groupedSections: sections })} />);
    expect(screen.getByTitle('In Harbour Survey')).toBeTruthy();
    expect(screen.getByTitle('On this device')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Collection actions' })).toHaveLength(2);

    rerender(<DocumentList model={stubModel({ groupedSections: sections, mayChangeWorkspaceCollections: false })} />);
    const [actions, ...others] = screen.getAllByRole('button', { name: 'Collection actions' });
    expect(others).toEqual([]);
    expect(actions!.closest('.document-browser__section')!.textContent).toContain('Work');
  });

  it('draws a section’s colour, and nothing for a value that isn’t one', () => {
    const swatchOf = (color: string) => {
      cleanup();
      render(<DocumentList model={stubModel({ groupedSections: [{ key: 'c1', collection: { ...collection, color }, docs: [] }] })} />);
      return document.querySelector<HTMLElement>('.document-browser__section-swatch')!.style.cssText;
    };
    expect(swatchOf('#ef4444')).toBe('background-color: rgb(239, 68, 68);');
    expect(swatchOf('url(//example.test/x)')).toBe('');
  });
});

describe('DocumentList — an empty collection', () => {
  beforeEach(() => cleanup());
  const hint = (chosenCollection: Collection, may: boolean) => {
    cleanup();
    render(<DocumentList model={stubModel({ documentList: [], chosenCollection, mayChangeWorkspaceCollections: may })} />);
    expect(screen.getByText('This collection is empty.')).toBeTruthy();
    return screen.queryByText(/Move to collection/) !== null;
  };

  it('says how to fill it, but not to somebody who can’t', () => {
    expect([hint(shared, true), hint(shared, false), hint(collection, false)]).toEqual([true, false, true]);
  });
});

/* ── SelectionBar (JP-385 facelift) ─────────────────────────────────────────── */

function selectionModel(over: Partial<DocumentBrowserModel> = {}): DocumentBrowserModel {
  return stubModel({
    documentList: [doc('l1'), doc('l2')],
    selectedIds: new Set(['l1']),
    selectedToMove: [doc('l1')],
    collections: [collection],
    assignments: { l1: 'c1' },
    handleSelectAll: vi.fn(),
    clearSelection: vi.fn(),
    handleBulkAssign: vi.fn(),
    handleBulkAssignNewCollection: vi.fn(),
    handleBulkExport: vi.fn(),
    handleBulkDelete: vi.fn(),
    ...over,
  });
}

describe('SelectionBar', () => {
  beforeEach(() => cleanup());

  it('shows the count, Select all for a partial selection, and Clear', () => {
    const handleSelectAll = vi.fn();
    const clearSelection = vi.fn();
    render(<SelectionBar model={selectionModel({ handleSelectAll, clearSelection })} />);

    expect(screen.getByText('1 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select all (2)' }));
    expect(handleSelectAll).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(clearSelection).toHaveBeenCalled();
  });

  it('hides Select all when everything is already selected', () => {
    render(<SelectionBar model={selectionModel({ selectedIds: new Set(['l1', 'l2']) })} />);
    expect(screen.queryByRole('button', { name: /Select all/ })).toBeNull();
  });

  it('assigns the selection through the collection menu', () => {
    const handleBulkAssign = vi.fn();
    render(<SelectionBar model={selectionModel({ handleBulkAssign })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add to collection' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Work' }));
    expect(handleBulkAssign).toHaveBeenCalledWith('c1');

    fireEvent.click(screen.getByRole('button', { name: 'Add to collection' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from collection' }));
    expect(handleBulkAssign).toHaveBeenCalledWith(null);
  });

  /** What “Add to collection” has, headings with a colon. Null when it isn't offered. */
  const offered = (over: Partial<DocumentBrowserModel>) => {
    cleanup();
    render(<SelectionBar model={selectionModel({ collections: [shared, collection], assignments: {}, ...over })} />);
    const button = screen.queryByRole('button', { name: 'Add to collection' });
    if (!button) return null;
    fireEvent.click(button);
    return [...screen.getByRole('menu').children]
      .filter((entry) => entry.getAttribute('role') !== 'separator')
      .map((entry) => `${entry.textContent}${entry.className.includes('heading') ? ':' : ''}`);
  };

  it('shows the workspace’s collections and this device’s under their names, and only what fits the selection', () => {
    const NEW = '+ New collection…';
    expect(offered({ selectedToMove: [doc('l1'), doc('r1', 'editor')] })).toEqual(
      ['Harbour Survey:', 'Specs', 'This device:', 'Work', NEW],
    );
    expect(offered({ selectedToMove: [doc('r1', 'editor')] })).toEqual(['Harbour Survey:', 'Specs', NEW]);
    expect(offered({ selectedToMove: [doc('l1')] })).toEqual(['This device:', 'Work', NEW]);
    // Where a workspace wouldn't take a new one.
    const mayChangeWorkspaceCollections = false;
    expect(offered({ selectedToMove: [doc('r1', 'editor')], mayChangeWorkspaceCollections })).toEqual(['Harbour Survey:', 'Specs']);
    expect(offered({ selectedToMove: [doc('l1')], mayChangeWorkspaceCollections })).toContain(NEW);
  });

  it('isn’t offered when they can’t move any of the selection', () => {
    expect(offered({ selectedToMove: [] })).toBeNull();
  });

  it('offers to take out of a collection only what is in one', () => {
    const remove = 'Remove from collection';
    expect(offered({ selectedToMove: [doc('l1'), doc('l2')], assignments: { l2: 'c1' } })).toContain(remove);
    expect(offered({ selectedToMove: [doc('l1')], assignments: { l2: 'c1' } })).not.toContain(remove);
  });

  it('says that the workspace’s are still loading, or couldn’t be', () => {
    const selectedToMove = [doc('r1', 'editor')];
    const without = { selectedToMove, collections: [collection] };
    expect(offered({ ...without, collectionsStatus: 'loading' })).toContain('Loading the workspace’s collections…');
    expect(offered({ ...without, collectionsStatus: 'failed' })).toContain('The workspace’s collections couldn’t be loaded.');
    expect(offered({ selectedToMove })?.join()).not.toMatch(/load/i);
  });

  it('wires Export and Delete to the bulk handlers', () => {
    const handleBulkExport = vi.fn();
    const handleBulkDelete = vi.fn();
    render(<SelectionBar model={selectionModel({ handleBulkExport, handleBulkDelete })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    expect(handleBulkExport).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(handleBulkDelete).toHaveBeenCalled();
  });
});

/* ── Move to collection ─────────────────────────────────────────────────────── */

describe('DocumentList — Move to collection', () => {
  beforeEach(() => {
    cleanup();
    cards.length = 0;
    useRelayDocumentStore.getState().setProvider({} as never);
  });
  afterEach(() => useRelayDocumentStore.getState().setProvider(null));

  /** What a document's card is offered: to be moved, and into a new collection. */
  const offeredFor = (record: DocumentRecord, over: Partial<DocumentBrowserModel> = {}) => {
    cards.length = 0;
    render(
      <DocumentList
        model={stubModel({
          documentList: [record],
          groupedSections: null,
          accentByDoc: new Map(),
          selectedIds: new Set(),
          hasSelection: false,
          isAvailableOffline: () => false,
          offlineStatuses: new Map(),
          offlineProgress: new Map(),
          assignments: {},
          collections: [],
          allTags: [],
          handleAssignToCollection: vi.fn(),
          handleAssignNewCollectionFor: vi.fn(),
          ...over,
        } as unknown as Partial<DocumentBrowserModel>)}
      />,
    );
    const props = cards[cards.length - 1]!;
    return [props['onAssignCollection'], props['onCreateCollectionFor']].map((offer) => offer !== undefined);
  };

  it('is for documents they can change', () => {
    expect(offeredFor(doc('mine'))).toEqual([true, true]);
    expect(offeredFor(doc('theirs', 'editor'))).toEqual([true, true]);
    expect(offeredFor(doc('theirs', 'viewer'))).toEqual([false, false]);
  });

  it('makes no new collection in a workspace that wouldn’t take it, but does on this device', () => {
    const over = { mayChangeWorkspaceCollections: false };
    expect(offeredFor(doc('theirs', 'editor'), over)).toEqual([true, false]);
    expect(offeredFor(doc('mine'), over)).toEqual([true, true]);
  });

  it('says on a workspace’s document that its collections aren’t known yet', () => {
    const noteFor = (record: DocumentRecord, over: Partial<DocumentBrowserModel>) => {
      offeredFor(record, over);
      return cards[cards.length - 1]!['collectionsNote'];
    };
    const theirs = doc('theirs', 'editor');
    expect(noteFor(theirs, { collectionsStatus: 'loading' })).toBe('Loading the workspace’s collections…');
    // Nothing is being loaded without a way there.
    const couldNot = 'The workspace’s collections couldn’t be loaded.';
    expect(noteFor(theirs, { collectionsStatus: 'loading', canReachWorkspace: false })).toBe(couldNot);
    expect(noteFor(theirs, { collectionsStatus: 'failed' })).toBe(couldNot);
    expect(noteFor(theirs, { collectionsStatus: 'known' })).toBeUndefined();
    expect(noteFor(doc('mine'), { collectionsStatus: 'loading' })).toBeUndefined();
  });

  it('isn’t for a document on its way to Trash', () => {
    setMovingToTrash('theirs', true);
    expect(offeredFor(doc('theirs', 'editor'))).toEqual([false, false]);
    setMovingToTrash('theirs', false);
  });
});

/* ── Edit permissions (DSK-94) ──────────────────────────────────────────────── */

describe('DocumentList — Edit permissions', () => {
  beforeEach(() => {
    cleanup();
    cards.length = 0;
  });

  const owned = {
    type: 'remote',
    id: 'r1',
    name: 'Plan',
    pageCount: 1,
    createdAt: 0,
    modifiedAt: 0,
    permission: 'owner',
  } as DocumentBrowserModel['documentList'][number];
  const listModel = (cloudSignedIn: boolean) =>
    stubModel({
      documentList: [owned],
      groupedSections: undefined,
      accentByDoc: new Map(),
      selectedIds: new Set(),
      hasSelection: false,
      isAvailableOffline: () => false,
      offlineStatuses: new Map(),
      offlineProgress: new Map(),
      currentUser: { id: 'me', role: 'member' },
      assignments: {},
      collections: [],
      allTags: [],
      relaySessionUsable: true,
      cloudSignedIn,
    } as unknown as Partial<DocumentBrowserModel>);

  it('is offered for an owned workspace document only while the session reaches the workspace', () => {
    render(<DocumentList model={listModel(true)} />);
    expect(typeof cards[cards.length - 1]?.['onEditPermissions']).toBe('function');

    cleanup();
    cards.length = 0;
    // The token is still good, but nothing reaches the workspace: saving the
    // shares would fail with "Not connected to host".
    render(<DocumentList model={listModel(false)} />);
    expect(cards[cards.length - 1]).toBeDefined();
    expect(cards[cards.length - 1]?.['onEditPermissions']).toBeUndefined();
  });
});

/* ── A document on its way to Trash ─────────────────────────────────────────── */

describe('DocumentList — a document moving to Trash', () => {
  beforeEach(() => {
    cleanup();
    cards.length = 0;
  });
  afterEach(() => useMovingToTrashStore.setState({ moving: {} }));

  const owned = {
    type: 'remote',
    id: 'r1',
    name: 'Plan',
    pageCount: 1,
    createdAt: 0,
    modifiedAt: 0,
    permission: 'owner',
  } as DocumentBrowserModel['documentList'][number];
  const listModel = () =>
    stubModel({
      documentList: [owned],
      groupedSections: undefined,
      accentByDoc: new Map(),
      selectedIds: new Set(),
      hasSelection: false,
      isAvailableOffline: () => false,
      offlineStatuses: new Map(),
      offlineProgress: new Map(),
      currentUser: { id: 'me', role: 'member' },
      assignments: {},
      collections: [],
      allTags: [],
      relaySessionUsable: true,
      cloudSignedIn: true,
      handleRename: vi.fn(),
      handleSetTags: vi.fn(),
    } as unknown as Partial<DocumentBrowserModel>);
  const card = () => cards[cards.length - 1]!;

  it('offers no Rename and no tags while it moves (Trash keeps the copy taken first)', () => {
    setMovingToTrash('r1', true);
    render(<DocumentList model={listModel()} />);
    expect(card()['onRename']).toBeUndefined();
    expect(card()['onSetTags']).toBeUndefined();
  });

  it('offers them again once the move ends, and while none is under way', () => {
    render(<DocumentList model={listModel()} />);
    expect(typeof card()['onRename']).toBe('function');
    expect(typeof card()['onSetTags']).toBe('function');
    act(() => setMovingToTrash('r1', true));
    expect(card()['onRename']).toBeUndefined();
    act(() => setMovingToTrash('r1', false));
    expect(typeof card()['onRename']).toBe('function');
  });
});
