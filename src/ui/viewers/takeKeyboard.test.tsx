/**
 * Reading a file with the keyboard: the part of each viewer that scrolls takes
 * the keyboard when the file has loaded, and only from inside the file. The
 * PDF reader used to focus the box around its pages, which doesn't scroll, so
 * Page Down did nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));
vi.mock('./pdf/PdfReader.css', () => ({}));
vi.mock('./pdf/exportPageImage', () => ({ exportPdfPageAsPngFile: vi.fn(async () => null) }));
vi.mock('./pdf/PdfToolbar', () => ({ PdfToolbar: () => null }));
const refs = { containerRef: { current: null as HTMLDivElement | null }, viewerRef: { current: null } };
vi.mock('./pdf/usePdfViewerController', () => ({
  usePdfViewerController: () => ({ ...refs, closeFind: () => {}, currentPage: 1, error: null, loading: false, outline: [] }),
}));

import { PdfViewer } from './PdfViewer';
import { SpreadsheetViewer } from './SpreadsheetViewer';
import { TextViewer } from './TextViewer';

/** Lets the file's bytes through. */
let arrive: () => void;
const measured = vi.fn();

beforeEach(() => {
  const bytes = new Promise<void>((resolve) => (arrive = resolve));
  const words = 'time,temperature\n00:00,6.1\n00:10,6.2';
  vi.stubGlobal('fetch', async () => {
    await bytes;
    return { ok: true, text: async () => words, arrayBuffer: async () => new TextEncoder().encode(words).buffer };
  });
  measured.mockClear();
  vi.stubGlobal('ResizeObserver', class { observe = measured; disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The writing, and an open file that has the keyboard, as its host leaves it. */
function Page({ children }: { children: ReactNode }) {
  const file = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => file.current?.focus(), []);
  return (
    <>
      <button>In the writing</button>
      <div className="file-viewer-content" ref={file} tabIndex={-1}>
        {children}
      </div>
    </>
  );
}

const loaded = (scroller: string) => {
  arrive();
  return waitFor(() => expect(document.querySelector(scroller)).not.toBeNull());
};

const files = [
  ['a text', <TextViewer blobUrl="blob:a" fileName="a.txt" />, '.text-viewer-content'],
  ['a spreadsheet', <SpreadsheetViewer blobUrl="blob:a" fileName="a.csv" />, '.spreadsheet-scroll-container'],
] as const;

describe('reading a file with the keyboard', () => {
  it.each(files)('%s scrolls with it as soon as it has loaded', async (_what, viewer, scroller) => {
    render(<Page>{viewer}</Page>);
    await loaded(scroller);
    expect(document.activeElement).toBe(document.querySelector(scroller));
  });

  it.each(files)('%s leaves it with someone who went back to type', async (_what, viewer, scroller) => {
    render(<Page>{viewer}</Page>);
    act(() => screen.getByText('In the writing').focus());
    await loaded(scroller);
    expect(document.activeElement).toBe(screen.getByText('In the writing'));
  });

  it('a spreadsheet’s grid is measured when it appears, so its rows fill a tall window', async () => {
    render(<Page>{files[1][1]}</Page>);
    await loaded('.spreadsheet-scroll-container');
    expect(measured).toHaveBeenCalledWith(document.querySelector('.spreadsheet-scroll-container'));
  });

  it('the pages of a PDF take it, which are what scrolls', () => {
    render(
      <Page>
        <PdfViewer blobUrl="blob:pdf" fileName="a.pdf" />
      </Page>,
    );
    expect(document.activeElement).toBe(document.querySelector('.pdf-reader__container'));
  });
});
