/**
 * A docked file is a pane, not a dialog: opening one leaves the keyboard where
 * it was, Escape closes it only from inside, and the keyboard then goes back to
 * where the file was opened from. Its header offers the other ways to show it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { FileDescriptor } from './fileDescriptor';

vi.mock('./FileViewerContent', () => ({
  FileViewerContent: ({ onClose, headerExtras }: { onClose: () => void; headerExtras?: ReactNode }) => (
    <>
      {headerExtras}
      <button onClick={onClose}>Close</button>
      <input aria-label="Find in the file" />
    </>
  ),
}));

import { DockedFileViewer } from './DockedFileViewer';
import { useFileView } from './useFileView';
import { cycleFocusRegion } from './layout/focusRegions';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';

const initialPreferences = useUIPreferencesStore.getState();
const initialSession = useSessionStore.getState();
const manual = { blobRef: 'blob://a', fileName: 'manual.pdf', mimeType: 'application/pdf', label: '' } as unknown as FileDescriptor;

/** The writing, with the pane beside it as App renders it. */
function Page() {
  const view = useFileView();
  return (
    <div className="app-main">
      <div data-focus-region="prose">
        <button>In the writing</button>
      </div>
      {view?.placement && <DockedFileViewer file={view.file} fills={view.placement === 'instead-of-canvas'} />}
    </div>
  );
}

const pane = () => screen.queryByRole('region', { name: 'File: manual.pdf' });
const open = () => act(() => useSessionStore.getState().openFileViewerFor(manual));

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

describe('a docked file', () => {
  it('opens without taking the keyboard, and has a name', () => {
    render(<Page />);
    screen.getByText('In the writing').focus();
    open();
    expect(pane()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByText('In the writing'));
  });

  it('closes with Escape from inside, and gives the keyboard back', () => {
    render(<Page />);
    const writing = screen.getByText('In the writing');
    writing.focus();
    open();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    act(() => screen.getByLabelText('Find in the file').focus());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    window.removeEventListener('keydown', heard);
    expect(pane()).toBeNull();
    expect(heard, 'one Escape does one thing').not.toHaveBeenCalled();
    expect(document.activeElement).toBe(writing);
  });

  it('stays open when Escape is pressed elsewhere', () => {
    render(<Page />);
    open();
    fireEvent.keyDown(screen.getByText('In the writing'), { key: 'Escape' });
    expect(pane()).not.toBeNull();
  });

  it('is reached with F6, as the other regions are', () => {
    render(<Page />);
    open();
    screen.getByText('In the writing').focus();
    act(() => cycleFocusRegion(1));
    expect(pane()!.contains(document.activeElement)).toBe(true);
    act(() => cycleFocusRegion(1));
    expect(document.activeElement).toBe(screen.getByText('In the writing'));
  });

  it('has a divider that sets its width, but not where it stands in for the canvas', () => {
    render(<Page />);
    open();
    const divider = screen.getByRole('separator', { name: 'Resize the file' });
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    const width = useUIPreferencesStore.getState().filePaneWidth;
    expect(width).toBeGreaterThan(0);
    expect(pane()!.style.flex).toBe(`0 0 ${width}px`);

    act(() => useUIPreferencesStore.getState().setDefaultLayout('technician'));
    expect(pane()!.style.flex).toBe('');
    expect(screen.queryByRole('separator', { name: 'Resize the file' })).toBeNull();
  });

  it('can float or fill the screen instead, and the choice holds for the next file', () => {
    render(<Page />);
    open();
    expect(screen.queryByRole('button', { name: 'Dock' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Float' }));
    expect(pane()).toBeNull();
    act(() => useSessionStore.getState().closeFileViewer());
    open();
    expect(pane()).toBeNull();
    act(() => useUIPreferencesStore.getState().setFileViewerMode('docked'));
    expect(pane()).not.toBeNull();
  });
});
