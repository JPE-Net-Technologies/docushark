/**
 * DocumentList — guards the collection-management surface stays wired (JP-365).
 * When grouped by collection, each section's ⋯ menu must invoke the model's
 * rename / delete handlers. (The Group control that flips on grouping lives in
 * DocumentsHome; here we feed `groupedSections` directly.)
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

const collection: Collection = { id: 'c1', name: 'Work', order: 0, createdAt: 0 };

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
    activeCollectionMenu: 'c1', // pre-open the section menu
    setActiveCollectionMenu: vi.fn(),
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

    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete collection' }));
    expect(handleDeleteCollection).toHaveBeenCalledWith(collection);
  });

  it('invokes handleRenameCollection with the collection', () => {
    const handleRenameCollection = vi.fn();
    render(<DocumentList model={stubModel({ handleRenameCollection })} />);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(handleRenameCollection).toHaveBeenCalledWith(collection);
  });
});

/* ── SelectionBar (JP-385 facelift) ─────────────────────────────────────────── */

function selectionModel(over: Partial<DocumentBrowserModel> = {}): DocumentBrowserModel {
  return stubModel({
    documentList: [
      { type: 'local', id: 'l1', name: 'One', pageCount: 1, createdAt: 0, modifiedAt: 0 },
      { type: 'local', id: 'l2', name: 'Two', pageCount: 1, createdAt: 0, modifiedAt: 0 },
    ] as DocumentBrowserModel['documentList'],
    selectedIds: new Set(['l1']),
    collections: [collection],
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
