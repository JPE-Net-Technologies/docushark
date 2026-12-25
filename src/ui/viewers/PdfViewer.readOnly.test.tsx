/**
 * The PDF reader offers "Send page to canvas" only where the canvas can take
 * it. On a read-only document (a viewer's, or one moving to Trash) the page
 * used to land on the canvas anyway, and the workspace dropped it. Reading,
 * find and bookmarks (kept on this device) stay.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));
vi.mock('./pdf/PdfReader.css', () => ({}));
vi.mock('./pdf/exportPageImage', () => ({ exportPdfPageAsPngFile: vi.fn(async () => null) }));
vi.mock('./pdf/usePdfViewerController', () => ({
  usePdfViewerController: () => ({
    closeFind: () => {},
    containerRef: { current: null },
    viewerRef: { current: null },
    currentPage: 1,
    error: null,
    loading: false,
    outline: [],
    goToDestination: () => {},
    goToPage: () => {},
  }),
}));
// The toolbar shows the button when it's given the action: what the reader
// decides is whether to give it.
vi.mock('./pdf/PdfToolbar', () => ({
  PdfToolbar: ({ onSendPageToCanvas }: { onSendPageToCanvas?: () => void }) =>
    onSendPageToCanvas ? <button onClick={onSendPageToCanvas}>Send page to canvas</button> : null,
}));

import { PdfViewer } from './PdfViewer';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../../test/openDocument';

afterEach(() => {
  cleanup();
  closeDocument();
});

describe.each(['view-only', 'moving-to-trash', 'not-here-yet'] as const)('a PDF on a read-only document (%s)', (why) => {
  beforeEach(() => openReadOnlyDocument(why));

  it('offers no Send page to canvas', () => {
    render(<PdfViewer blobUrl="blob:pdf" fileName="spec.pdf" />);
    expect(screen.queryByText('Send page to canvas')).toBeNull();
  });
});

describe('a PDF on an editable document (for contrast)', () => {
  beforeEach(() => openEditableDocument());

  it('offers Send page to canvas', () => {
    render(<PdfViewer blobUrl="blob:pdf" fileName="spec.pdf" />);
    expect(screen.getByText('Send page to canvas')).toBeTruthy();
  });
});
