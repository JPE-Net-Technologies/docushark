/**
 * The title of a read-only document (a viewer's, or one moving to Trash) is
 * shown, not offered for renaming: in the toolbar, in the phone's title
 * popover, and when the "Give this document a name?" prompt asks for it.
 * Before, all three opened a name field, and the rename was then lost.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DocumentInfo } from './UnifiedToolbar';
import { MobileDocumentInfo } from './mobile/MobileDocumentInfo';
import { usePersistenceStore, UNTITLED_DOCUMENT_NAME } from '../store/persistenceStore';
import { useNotificationStore } from '../store/notificationStore';
import { setMovingToTrash } from '../store/movingToTrash';
import { clearNotLive } from '../store/notLive';
import { useDocumentNamingStore } from '../services/documentNaming';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument, READ_ONLY_REASONS } from '../test/openDocument';

beforeEach(() => {
  usePersistenceStore.setState({
    currentDocumentId: OPEN_DOC_ID,
    currentDocumentName: 'Plan',
    documents: { [OPEN_DOC_ID]: { id: OPEN_DOC_ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 } },
  });
});

afterEach(() => {
  cleanup();
  closeDocument();
});

const nameField = () => document.querySelector('input.document-name-input, input.mobile-doc-info-input');

describe.each(READ_ONLY_REASONS)('the title of a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));
  const notice = {
    'view-only': 'This document is view only',
    'moving-to-trash': 'This document is moving to Trash',
    'moving-to-personal': 'This document is moving to Personal',
    'moving-to-workspace': 'This document is moving to the workspace',
    'not-here-yet': 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.',
    'content-lost': 'The workspace has lost this document’s content. You can edit it once a copy has been put back.',
  }[why];

  it('in the toolbar: the name, with no way to rename it', () => {
    render(<DocumentInfo />);
    const name = screen.getByText('Plan');
    expect(name.closest('button')).toBeNull();
    expect(name.getAttribute('title')).toBe(notice);
    fireEvent.click(name);
    fireEvent.doubleClick(name);
    expect(nameField()).toBeNull();
  });

  it('the naming prompt opens no name field', () => {
    render(<DocumentInfo />);
    act(() => useDocumentNamingStore.getState().requestTitleEdit());
    expect(nameField()).toBeNull();
  });

  it('an untitled one is not offered for naming, on the desktop or the phone', () => {
    usePersistenceStore.setState({ currentDocumentName: UNTITLED_DOCUMENT_NAME });
    render(<DocumentInfo />);
    render(<MobileDocumentInfo />);
    expect(screen.queryByTitle('Name this document')).toBeNull();
    expect(screen.getByRole('button', { name: /^Document: Untitled Document/ }).getAttribute('title')).toBe(UNTITLED_DOCUMENT_NAME);
  });

  it("in the phone's title popover: the name, and no Rename", () => {
    render(<MobileDocumentInfo />);
    fireEvent.click(screen.getByRole('button', { name: /^Document: Plan/ }));
    expect(screen.getByRole('dialog', { name: 'Document info' })).toBeTruthy();
    expect(nameField()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
    expect(screen.getByText(notice)).toBeTruthy();
  });
});

// "All changes saved", with a green tick, contradicts "The workspace has lost
// this document's content".
describe.each(READ_ONLY_REASONS)('the save status of a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));
  afterEach(() => usePersistenceStore.setState({ isDirty: false }));
  const isShown = why !== 'content-lost';

  it('is beside the name, unless the workspace has lost the content', () => {
    const { container } = render(<DocumentInfo />);
    expect(container.querySelector('.document-status') !== null).toBe(isShown);
    act(() => clearNotLive());
    expect(container.querySelector('.document-status')).not.toBeNull();
  });

  it.each([['Saved', false], ['Unsaved changes', true]])('is in the phone’s title popover, unless the workspace has lost the content: %s', (status, isDirty) => {
    usePersistenceStore.setState({ isDirty });
    render(<MobileDocumentInfo />);
    const title = screen.getByRole('button', { name: /^Document: Plan/ });
    expect(title.getAttribute('aria-label')).toBe(`Document: Plan. ${isShown ? status : 'Content lost'}.`);
    expect(title.classList.contains('is-dirty')).toBe(isShown && isDirty);
    fireEvent.click(title);
    expect(screen.queryByText(status) !== null).toBe(isShown);
  });
});

// The toolbar's name field can be open when the document turns read-only (a
// demotion, or a move to Trash starting): the rename is refused, and says why
// rather than putting the old name back without a word.
describe('a rename under way when the document turns read-only', () => {
  beforeEach(() => openEditableDocument());

  it('in the toolbar: Enter leaves the name, and says why', () => {
    useNotificationStore.setState({ notifications: [] });
    render(<DocumentInfo />);
    fireEvent.click(screen.getByTitle('Click to rename'));
    const field = nameField() as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'Renamed' } });
    act(() => setMovingToTrash(OPEN_DOC_ID, true));
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(usePersistenceStore.getState().currentDocumentName).toBe('Plan');
    expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual([
      'This document is moving to Trash, so it can’t be renamed.',
    ]);
    expect(nameField()).toBeNull();
  });
});

describe('the title of an editable document (for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('renames from the toolbar', () => {
    render(<DocumentInfo />);
    fireEvent.click(screen.getByTitle('Click to rename'));
    const field = nameField() as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'Renamed' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(usePersistenceStore.getState().currentDocumentName).toBe('Renamed');
  });

  it('an untitled one invites a name, on the desktop and the phone', () => {
    usePersistenceStore.setState({ currentDocumentName: UNTITLED_DOCUMENT_NAME });
    render(<DocumentInfo />);
    render(<MobileDocumentInfo />);
    expect(screen.getAllByTitle('Name this document')).toHaveLength(2);
  });

  it('renames from the phone popover', () => {
    render(<MobileDocumentInfo />);
    fireEvent.click(screen.getByRole('button', { name: /^Document: Plan/ }));
    fireEvent.change(nameField()!, { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(usePersistenceStore.getState().currentDocumentName).toBe('Renamed');
  });
});
