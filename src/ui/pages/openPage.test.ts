/**
 * The page decides the view (DSK-261): in Relaxed, a diagram opens in the
 * canvas and a writing page in the text; Split stays where it shows both.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openPage, showCanvas } from './openPage';
import { readCurrentPage } from './pagesOnScreen';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

const setWindow = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
};

let diagram = '';

beforeEach(() => {
  setWindow(1280, 800);
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  useRichTextPagesStore.getState().createPage('Prose', undefined, 'w1');
  useRichTextPagesStore.getState().createPage('Prose p.2', undefined, 'w2');
  usePageStore.getState().reset();
  diagram = usePageStore.getState().createPage('Canvas');
});

afterEach(() => setWindow(1024, 768));

const focus = () => useSessionStore.getState().relaxedFocus;

describe('openPage', () => {
  it('opens a diagram in the canvas, and a writing page in the text', () => {
    useSessionStore.getState().setRelaxedFocus('write');
    openPage('canvas', diagram);
    expect(usePageStore.getState().activePageId).toBe(diagram);
    expect(focus()).toBe('diagram');

    openPage('prose', 'w2');
    expect(useRichTextPagesStore.getState().activePageId).toBe('w2');
    expect(focus()).toBe('write');
  });

  it('leaves Split alone where it shows both', () => {
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    openPage('prose', 'w2');
    expect(focus()).toBe('split');
  });

  it('shows the canvas from Split where the panes are narrow: a phone, either way up', () => {
    setWindow(375, 812);
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    expect(focus()).toBe('diagram');

    setWindow(844, 390);
    useSessionStore.getState().setRelaxedFocus('split');
    openPage('canvas', diagram);
    expect(focus()).toBe('diagram');
  });

  it('keeps the view in the other layouts', () => {
    useUIPreferencesStore.getState().setDefaultLayout('power');
    useSessionStore.getState().setRelaxedFocus('write');
    openPage('canvas', diagram);
    expect(usePageStore.getState().activePageId).toBe(diagram);
    expect(focus()).toBe('write');
    useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  });
});

describe('openPage in every layout (DSK-263)', () => {
  const prefs = () => useUIPreferencesStore.getState();
  const documentShown = (mode: 'designer' | 'technician' | 'power') =>
    prefs().layout.modeOverrides[mode]?.document?.visible;

  it('opens the document panel for a writing page in Designer, where it starts hidden', () => {
    prefs().setDefaultLayout('designer');
    openPage('prose', 'w2');
    expect(useRichTextPagesStore.getState().activePageId).toBe('w2');
    expect(documentShown('designer')).toBe(true);
  });

  it('brings back a hidden document panel in Technician and Power', () => {
    for (const mode of ['technician', 'power'] as const) {
      prefs().setDefaultLayout(mode);
      prefs().setPanelVisibleFor(mode, 'document', false);
      openPage('prose', 'w1');
      expect(documentShown(mode)).toBe(true);
    }
  });

  it('leaves the layouts alone for a diagram, which their canvas always shows', () => {
    prefs().setDefaultLayout('designer');
    const before = JSON.stringify(prefs().layout.modeOverrides.designer);
    openPage('canvas', diagram);
    expect(usePageStore.getState().activePageId).toBe(diagram);
    expect(JSON.stringify(prefs().layout.modeOverrides.designer)).toBe(before);
  });

  it('makes the page’s view the one last worked in, leaves full screen for a diagram, and closes the sidebar over the page', () => {
    useSessionStore.setState({ editorFullscreen: true, pagesOverlayOpen: true });
    openPage('canvas', diagram);
    expect(useSessionStore.getState()).toMatchObject({
      lastSurface: 'canvas',
      editorFullscreen: false,
      pagesOverlayOpen: false,
    });
    useSessionStore.setState({ editorFullscreen: true });
    openPage('prose', 'w1');
    expect(useSessionStore.getState()).toMatchObject({ lastSurface: 'prose', editorFullscreen: true });
  });

  it('has the page commands act on the writing while a docked file is in the canvas’s place', () => {
    const session = useSessionStore.getState();
    session.setRelaxedFocus('split');
    openPage('canvas', diagram);
    expect(readCurrentPage()).toEqual({ kind: 'canvas', id: diagram });
    session.openFileViewerFor({ blobRef: 'a', fileName: 'manual.pdf', mimeType: 'application/pdf' } as never);
    expect(readCurrentPage()?.kind).toBe('prose');
    session.closeFileViewer();
    expect(readCurrentPage()?.kind).toBe('canvas');
  });

  it('closes a file docked in the canvas’s place to show a diagram, and no other file', () => {
    const manual = { blobRef: 'blob://a', fileName: 'manual.pdf', mimeType: 'application/pdf', label: '' } as never;
    const session = useSessionStore.getState();
    const isOpen = () => useSessionStore.getState().viewingFile !== null;
    session.setRelaxedFocus('split');
    session.openFileViewerFor(manual);
    openPage('prose', 'w1');
    expect(isOpen(), 'beside the writing, it can stay').toBe(true);
    openPage('canvas', diagram);
    expect(isOpen()).toBe(false);

    session.openFileViewerFor(manual);
    showCanvas();
    expect(isOpen()).toBe(false);

    // Beside the writing alone it covers nothing: the canvas comes, and the file stays beside it.
    session.setRelaxedFocus('write');
    session.openFileViewerFor(manual);
    openPage('canvas', diagram);
    expect(isOpen()).toBe(true);
    session.closeFileViewer();
  });
});
