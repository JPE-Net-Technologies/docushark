/**
 * Replacing a file shape's contents, or re-uploading a missing one, writes the
 * shape: not on a read-only document, from whichever surface asks (the file
 * viewer, the canvas menu, the Properties panel), including one that was open
 * before the document turned read-only.
 *
 * The blob pipeline is stubbed (jsdom has no IndexedDB), so a replace on an
 * editable document completes as it does in the app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../storage/uploadLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/uploadLimits')>()),
  uploadRejectionReason: async () => null,
}));
vi.mock('./FileIntegrityValidator', () => ({ validateFileIntegrity: async () => ({ valid: true }) }));
vi.mock('./ThumbnailGenerator', () => ({ generateThumbnail: async () => null }));
vi.mock('../storage/BlobStorage', () => ({ blobStorage: { saveBlob: async () => 'f'.repeat(64) } }));

import { replaceFileContents, reuploadMissingBlob } from './FileReplaceService';
import { useDocumentStore } from '../store/documentStore';
import { useNotificationStore } from '../store/notificationStore';
import { DEFAULT_FILE_SHAPE, type FileShape, type Shape } from '../shapes/Shape';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

const OLD = 'a'.repeat(64);
const fileShape = (): Shape =>
  ({
    ...DEFAULT_FILE_SHAPE,
    id: 'file-1', type: 'file', x: 0, y: 0, rotation: 0, opacity: 1, locked: false, visible: true,
    blobRef: OLD, fileName: 'old.pdf', mimeType: 'application/pdf', fileSize: 10, fileCategory: 'pdf',
  }) as unknown as Shape;
const replacement = () => new File(['%PDF-1.4 new'], 'new.pdf', { type: 'application/pdf' });
const stored = () => useDocumentStore.getState().shapes['file-1'] as FileShape;
const notices = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(() => {
  useDocumentStore.getState().clear();
  useDocumentStore.getState().addShape(fileShape());
  useNotificationStore.setState({ notifications: [] });
});
afterEach(() => closeDocument());

describe.each([
  ['view-only', 'This document is view only, so nothing can be added to it.'],
  ['moving-to-trash', 'This document is moving to Trash, so nothing can be added to it.'],
  ['not-here-yet', 'This document isn’t fully on this device yet, so nothing can be added to it. You can edit it once your workspace can be reached.'],
  ['content-lost', 'The workspace has lost this document’s content, so nothing can be added to it. You can edit it once a copy has been put back.'],
] as const)('a read-only document (%s)', (why, notice) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('a replace changes nothing, and says why', async () => {
    expect((await replaceFileContents('file-1', replacement())).success).toBe(false);
    expect(stored().blobRef).toBe(OLD);
    expect(stored().fileName).toBe('old.pdf');
    expect(notices()).toEqual([notice]);
  });

  it('so does a re-upload', async () => {
    expect((await reuploadMissingBlob('file-1', replacement())).success).toBe(false);
    expect(stored().blobRef).toBe(OLD);
    expect(notices()).toEqual([notice]);
  });
});

describe('an editable document (for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('a replace writes the new file to the shape', async () => {
    expect((await replaceFileContents('file-1', replacement())).success).toBe(true);
    expect(stored().blobRef).toBe('f'.repeat(64));
    expect(stored().fileName).toBe('new.pdf');
  });
});
