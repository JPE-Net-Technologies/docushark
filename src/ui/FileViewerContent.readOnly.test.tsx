/**
 * The file viewer on a read-only document. It opens there to read (a prose file
 * chip opens it whatever the editor's editability, and a canvas viewer can be
 * open when the switch comes), so its header must not change the document:
 * Cite adds to the document's reference library, and Replace and Re-upload
 * write the file shape. And in an editable one: what the header asks is about
 * the file on screen.
 *
 * Only the PDF parsing (`citePdf`), the blob layer and the PDF reader are
 * stubbed; the viewer, `citeMinimal`, `importReferences` and the reference
 * store are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const blob = vi.hoisted(() => ({ url: 'blob:fake' as string | null }));
vi.mock('../storage/blobResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/blobResolver')>()),
  resolveBlobObjectUrl: async () => blob.url,
}));
vi.mock('../storage/BlobStorage', async (importOriginal) => {
  const real = await importOriginal<typeof import('../storage/BlobStorage')>();
  return {
    ...real,
    blobStorage: { ...real.blobStorage, loadBlob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }) },
  };
});
type CitePdfModule = typeof import('../services/citations/citePdf');
const cite = vi.hoisted(() => ({
  /** What the PDF's parse finds; the default is a PDF with no DOI, as the real `citePdf` reports one. */
  impl: null as null | ((real: CitePdfModule) => ReturnType<CitePdfModule['citePdf']>),
}));
vi.mock('../services/citations/citePdf', async (importOriginal) => {
  const real = await importOriginal<CitePdfModule>();
  return {
    ...real,
    citePdf: async () => (cite.impl ? cite.impl(real) : { status: 'no-doi' as const, doi: null, title: 'A paper' }),
  };
});
vi.mock('./viewers/PdfViewer', () => ({ default: () => null }));

import { FileViewerContent } from './FileViewerContent';
import { useReferenceStore } from '../store/referenceStore';
import { useNotificationStore } from '../store/notificationStore';
import { setMovingToTrash } from '../store/movingToTrash';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument, READ_ONLY_REASONS } from '../test/openDocument';
import type { FileDescriptor } from './fileDescriptor';

const pdf: FileDescriptor = {
  blobRef: 'a'.repeat(64),
  fileName: 'paper.pdf',
  mimeType: 'application/pdf',
  fileSize: 1000,
  fileCategory: 'pdf',
  sourceId: 'a'.repeat(64),
} as FileDescriptor;

/** What a canvas file shape's viewer gets: it can replace and re-upload. */
const canvasPdf = () => ({ ...pdf, onReplace: vi.fn(async () => true), onRecover: vi.fn(async () => true) });

const references = () => useReferenceStore.getState().listReferences().length;
const citeButton = () => screen.queryByTitle(/Cite this PDF/);
const notices = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(() => {
  blob.url = 'blob:fake';
  cite.impl = null;
  useReferenceStore.setState({ items: {} });
  useNotificationStore.setState({ notifications: [] });
});
afterEach(() => {
  cleanup();
  closeDocument();
});

/** Cite a PDF the parse finds no DOI in: the prompt opens. */
async function openCitePrompt() {
  await act(async () => {
    fireEvent.click(await screen.findByTitle(/Cite this PDF/));
  });
  return screen.findByText('Add minimal reference instead');
}

describe.each(READ_ONLY_REASONS)('a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('a PDF opens to read: Download and the file info, no Cite and no Replace', async () => {
    render(<FileViewerContent descriptor={canvasPdf()} onClose={() => {}} />);
    expect(await screen.findByTitle('Download file')).toBeTruthy();
    expect(screen.getByTitle('File info')).toBeTruthy();
    expect(citeButton()).toBeNull();
    expect(screen.queryByTitle('Replace with different file')).toBeNull();
  });

  it('a missing file offers no re-upload', async () => {
    blob.url = null;
    render(<FileViewerContent descriptor={canvasPdf()} onClose={() => {}} />);
    expect(await screen.findByText('File Not Found')).toBeTruthy();
    expect(screen.queryByText('Re-upload File')).toBeNull();
    expect(screen.getByText('The file content is missing from local storage.')).toBeTruthy();
  });
});

describe('a document that turns read-only while the viewer is open', () => {
  beforeEach(() => openEditableDocument());

  it('closes the Cite prompt, and its minimal reference is gone with it', async () => {
    render(<FileViewerContent descriptor={pdf} onClose={() => {}} />);
    await openCitePrompt();
    act(() => setMovingToTrash(OPEN_DOC_ID, true));
    expect(screen.queryByText('Add minimal reference instead')).toBeNull();
    expect(citeButton()).toBeNull();
    expect(references()).toBe(0);
  });

  it('a lookup that ends after the switch adds nothing, and says why', async () => {
    cite.impl = async (real) => {
      // The document turns read-only while the PDF is being read.
      act(() => setMovingToTrash(OPEN_DOC_ID, true));
      return { status: real.citeMinimal('paper.pdf', 'A paper'), doi: null, title: 'A paper' };
    };
    render(<FileViewerContent descriptor={pdf} onClose={() => {}} />);
    await act(async () => {
      fireEvent.click(await screen.findByTitle(/Cite this PDF/));
    });
    expect(references()).toBe(0);
    expect(notices()).toContain('This document is moving to Trash, so nothing can be added to it.');
  });

  it('a lookup that ends once another document is open says that nothing was added', async () => {
    cite.impl = async () => ({ status: 'moved-on', doi: '10.1000/tides', title: 'A paper' });
    render(<FileViewerContent descriptor={pdf} onClose={() => {}} />);
    await act(async () => {
      fireEvent.click(await screen.findByTitle(/Cite this PDF/));
    });
    expect(notices()).toEqual(['The reference wasn’t added: you had gone on to another page or document by then.']);
  });
});

describe('an editable document (the same viewer, for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('Cite adds a reference, and Replace is offered', async () => {
    render(<FileViewerContent descriptor={canvasPdf()} onClose={() => {}} />);
    expect(await screen.findByTitle('Replace with different file')).toBeTruthy();
    const minimal = await openCitePrompt();
    await act(async () => {
      fireEvent.click(minimal);
    });
    expect(references()).toBe(1);
  });

  // A docked or floating file leaves the page in reach, where another can be opened.
  const second: FileDescriptor = { ...pdf, blobRef: 'b'.repeat(64), sourceId: 'b'.repeat(64), fileName: 'second.pdf' };

  it('a second file is not asked about the first: its reference would get the first one’s title', async () => {
    const view = render(<FileViewerContent descriptor={pdf} onClose={() => {}} />);
    await openCitePrompt();
    view.rerender(<FileViewerContent descriptor={second} onClose={() => {}} />);
    expect(await screen.findByText('second.pdf')).toBeTruthy();
    expect(screen.queryByText('Add minimal reference instead')).toBeNull();
  });

  it('a lookup that ends after a second file was opened doesn’t ask about that one', async () => {
    let found: (result: Awaited<ReturnType<CitePdfModule['citePdf']>>) => void = () => {};
    cite.impl = () => new Promise((resolve) => (found = resolve));
    const view = render(<FileViewerContent descriptor={pdf} onClose={() => {}} />);
    await act(async () => {
      fireEvent.click(await screen.findByTitle(/Cite this PDF/));
    });
    view.rerender(<FileViewerContent descriptor={second} onClose={() => {}} />);
    await act(async () => found({ status: 'no-doi', doi: null, title: 'A paper' }));
    expect(screen.queryByText('Add minimal reference instead')).toBeNull();
    expect((citeButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('a missing file offers its re-upload', async () => {
    blob.url = null;
    render(<FileViewerContent descriptor={canvasPdf()} onClose={() => {}} />);
    expect(await screen.findByText('Re-upload File')).toBeTruthy();
  });
});
