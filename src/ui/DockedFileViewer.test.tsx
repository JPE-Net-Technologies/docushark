/**
 * An open file and the keyboard. However it's shown, the file takes the
 * keyboard when it opens and gives it back when it closes. Docked, it's a pane
 * and not a dialog: the page beside it stays in reach, F6 goes there and back,
 * and Escape closes it only from inside. Its header offers the other ways to
 * show it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// The file's bytes never arrive: what's tested is around it.
vi.mock('../storage/blobResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage/blobResolver')>()),
  resolveBlobObjectUrl: () => new Promise(() => {}),
}));

import { DockedFileViewer } from './DockedFileViewer';
import type { FileDescriptor } from './fileDescriptor';
import type { FileViewerMode } from './fileViewerMode';
import { FileViewerHost } from './FileViewerHost';
import { useFileView } from './useFileView';
import { cycleFocusRegion } from './layout/focusRegions';
import type { Shape } from '../shapes/Shape';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

const initialPreferences = useUIPreferencesStore.getState();
const initialSession = useSessionStore.getState();
const file = (name: string) =>
  ({ blobRef: name, sourceId: name, fileName: name, mimeType: 'text/plain', fileSize: 1, fileCategory: 'text' }) as unknown as FileDescriptor;

/** The writing, and the canvas where a test has one, with the open file as App shows it. */
function Page({ canvas = false }: { canvas?: boolean }) {
  const view = useFileView();
  return (
    <div className="app-main">
      <div data-focus-region="prose">
        <button>In the writing</button>
      </div>
      {canvas && (
        <div data-focus-region="canvas">
          <button>On the canvas</button>
        </div>
      )}
      {view?.placement && <DockedFileViewer file={view.file} fills={view.placement === 'instead-of-canvas'} />}
      <FileViewerHost />
    </div>
  );
}

const pane = () => screen.queryByRole('region', { name: 'File: manual.txt' });
const writing = () => screen.getByText('In the writing');
const content = () => document.querySelector('.file-viewer-content');
const showAs = (mode: FileViewerMode) => act(() => useUIPreferencesStore.getState().setFileViewerMode(mode));
const open = (name = 'manual.txt') => act(() => useSessionStore.getState().openFileViewerFor(file(name)));
const close = () => act(() => useSessionStore.getState().closeFileViewer());

/** Open it as the chip in the writing does: with the keyboard there. */
function openFromWriting() {
  render(<Page />);
  writing().focus();
  open();
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  useUIPreferencesStore.setState(initialPreferences, true);
  useSessionStore.setState(initialSession, true);
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().setRelaxedFocus('write');
  // jsdom lays nothing out; what's on screen has boxes.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('an open file and the keyboard', () => {
  it.each<FileViewerMode>(['docked', 'floating', 'modal'])('takes it, and gives it back: %s', (mode) => {
    showAs(mode);
    openFromWriting();
    expect(content()!.contains(document.activeElement)).toBe(true);
    close();
    expect(document.activeElement).toBe(writing());
  });

  it('gives it back after showing another way', () => {
    openFromWriting();
    fireEvent.click(screen.getByRole('button', { name: 'Float' }));
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(content()!.contains(document.activeElement)).toBe(true);
    close();
    expect(document.activeElement).toBe(writing());
  });

  it('takes it for the next file, and doesn’t take it back from the page meanwhile', () => {
    openFromWriting();
    act(() => writing().focus());
    act(() => useUIPreferencesStore.getState().setFilePaneWidth(500));
    expect(document.activeElement).toBe(writing());
    open('readings.csv');
    expect(content()!.contains(document.activeElement)).toBe(true);
  });
});

describe('an open file that was left for the page beside it', () => {
  const divider = () => screen.getByRole('separator', { name: 'Resize the file' });
  /** Another part of the app comes over the file and goes, as the palette does. */
  const visitPalette = () => {
    (content() as HTMLElement).focus();
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    field.remove();
    (content() as HTMLElement).focus();
  };

  it.each<[string, FileViewerMode, () => void]>([
    ['docked', 'docked', () => {}],
    ['floating', 'floating', () => {}],
    ['with a press on something that takes no keyboard before', 'docked', () => writing().blur()],
    ['with the divider moved before', 'docked', () => divider().focus()],
    ['with the palette opened over the file before', 'docked', visitPalette],
  ])('gives the keyboard back there, not where it was opened from: %s', (_case, mode, before) => {
    showAs(mode);
    render(<Page canvas />);
    screen.getByText('On the canvas').focus();
    open();
    act(() => writing().focus());
    act(before);
    // A press on × takes the keyboard, then closes.
    const x = screen.getByTitle('Close (Escape)');
    act(() => x.focus());
    fireEvent.click(x);
    expect(content()).toBeNull();
    expect(document.activeElement).toBe(writing());
  });
});

describe('an open file and its document', () => {
  const openDocument = (id: string | null) => act(() => useDocumentRegistry.setState({ activeDocumentId: id }));
  afterEach(() => openDocument(null));

  it.each<FileViewerMode>(['docked', 'floating', 'modal'])('closes with it: %s', (mode) => {
    openDocument('d1');
    showAs(mode);
    openFromWriting();
    openDocument('d2');
    expect(content()).toBeNull();
  });

  it('stays when a new document is saved for the first time', () => {
    openFromWriting();
    openDocument('d1');
    expect(pane()).not.toBeNull();
  });
});

describe('a file opened from its card', () => {
  const card = { ...file('manual.txt'), id: 'f1', type: 'file' } as unknown as Shape;
  const onPage = (shapes: Record<string, Shape>) => act(() => useDocumentStore.setState({ shapes }));
  afterEach(() => onPage({}));

  it.each<FileViewerMode>(['docked', 'floating', 'modal'])('closes when the card goes, and stays closed when it comes back: %s', (mode) => {
    showAs(mode);
    render(<Page />);
    onPage({ f1: card });
    act(() => useSessionStore.getState().openFileViewer('f1'));
    expect(content()).not.toBeNull();

    // Deleted, or another page opened, which has shapes of its own.
    onPage({});
    expect(content()).toBeNull();
    writing().focus();
    // Undone, or the page opened again, while someone types.
    onPage({ f1: card });
    expect(content()).toBeNull();
    expect(document.activeElement).toBe(writing());
  });
});

describe('a docked file', () => {
  it('stays over the writing in full screen when it floats', () => {
    showAs('floating');
    openFromWriting();
    act(() => useSessionStore.getState().setEditorFullscreen(true));
    expect(content()).not.toBeNull();
  });

  it('closes when the writing is put in full screen, and one opened there fills the screen', () => {
    openFromWriting();
    act(() => useSessionStore.getState().setEditorFullscreen(true));
    expect(content()).toBeNull();
    open();
    expect(document.querySelector('.file-viewer-modal .file-viewer-content')).not.toBeNull();
  });

  it('closes with Escape from inside, and with nothing else hearing it', () => {
    openFromWriting();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    window.removeEventListener('keydown', heard);
    expect(pane()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(writing());
  });

  it('stays open when Escape is pressed elsewhere', () => {
    openFromWriting();
    fireEvent.keyDown(writing(), { key: 'Escape' });
    expect(pane()).not.toBeNull();
  });

  it('is one of the regions F6 goes round', () => {
    openFromWriting();
    act(() => cycleFocusRegion(1));
    expect(document.activeElement).toBe(writing());
    act(() => cycleFocusRegion(1));
    // Where it had the keyboard when it opened.
    expect(document.activeElement).toBe(content());
  });

  it('has a divider that sets its width, but not where it stands in for the canvas', () => {
    openFromWriting();
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize the file' }), { key: 'ArrowLeft' });
    const width = useUIPreferencesStore.getState().filePaneWidth;
    expect(width).toBeGreaterThan(0);
    // It gives way when the row is short of room, so its buttons stay in the window.
    expect(pane()!.style.flex).toBe(`0 1 ${width}px`);

    close();
    act(() => useUIPreferencesStore.getState().setDefaultLayout('technician'));
    open();
    expect(pane()!.style.flex).toBe('');
    expect(screen.queryByRole('separator', { name: 'Resize the file' })).toBeNull();
  });

  it('is never too narrow to read, and leaves the writing room to be', () => {
    // A row 1280 px wide, where the writing takes what the file leaves.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: this.className === 'app-main' ? 1280 : 0 } as DOMRect;
    });
    openFromWriting();
    writing().parentElement!.style.flexGrow = '1';
    const divider = screen.getByRole('separator', { name: 'Resize the file' });
    fireEvent.keyDown(divider, { key: 'End' });
    expect(useUIPreferencesStore.getState().filePaneWidth).toBe(1280 - 320);
    fireEvent.keyDown(divider, { key: 'Home' });
    expect(useUIPreferencesStore.getState().filePaneWidth).toBe(320);
  });

  it('is resized from the width it has, where that’s less than it was given', () => {
    // Made 960 px wide, then left with 660 by the Pages sidebar.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(660);
    act(() => useUIPreferencesStore.getState().setFilePaneWidth(960));
    openFromWriting();
    const divider = screen.getByRole('separator', { name: 'Resize the file' });
    expect(divider.getAttribute('aria-valuenow')).toBe('660');
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(useUIPreferencesStore.getState().filePaneWidth).toBe(644);
  });

  it.each<[string, number, boolean, string[]]>([
    ['a phone: nothing but the full screen it has', 390, true, []],
    ['a narrow window: no pane, for want of room', 600, false, ['Float']],
  ])('offers only what fits, on %s', (_window, width, phone, offered) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) => ({ matches: phone && query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    useUIPreferencesStore.setState({ mobilePreviewAccepted: true });
    openFromWriting();
    expect(document.querySelector('.file-viewer-modal .file-viewer-content')).not.toBeNull();
    const ways = ['Dock', 'Float', 'Full screen'].filter((name) => screen.queryByRole('button', { name }));
    expect(ways).toEqual(offered);
  });

  it('can float or fill the screen instead, and the choice holds for the next file', () => {
    openFromWriting();
    expect(screen.queryByRole('button', { name: 'Dock' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Float' }));
    expect(pane()).toBeNull();
    close();
    open();
    expect(pane()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dock' }));
    expect(pane()).not.toBeNull();
  });
});
