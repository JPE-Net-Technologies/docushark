/**
 * App's layout branching (DSK-52): which regions render, and how, for each
 * layout and Relaxed focus. The rules have their own tests (modes.test.ts,
 * layersPlacement, pagesPlacement); these render App itself and read the
 * region structure off the DOM, so a change to App's wiring shows up here.
 *
 * App's heavy children (the canvas engine, the editor, the toolbars) are
 * stubbed to markers carrying the props that matter, and the session is a
 * guest's, which skips the start-up work (persistence, cloud restore) that
 * App's layout doesn't depend on.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { DockSide, LayoutMode, PanelId, RelaxedFocus } from './layout/types';

vi.mock('./CanvasContainer', () => ({ CanvasContainer: () => <div data-testid="canvas" /> }));
vi.mock('./DocumentEditorPanel', () => ({
  DocumentEditorPanel: ({ presentation }: { presentation?: string }) => (
    <div data-testid="document-editor" data-presentation={presentation ?? 'docked'} />
  ),
}));
vi.mock('./PropertyPanel', () => ({
  PropertyPanel: ({ className, layersTab }: { className?: string; layersTab?: boolean }) => (
    <div data-testid="properties" className={className} data-layers-tab={String(!!layersTab)} />
  ),
}));
vi.mock('./LayerPanel', () => ({ LayerPanel: () => <div data-testid="layers" /> }));
vi.mock('./NavigatorPanel', () => ({
  NavigatorPanel: ({ docked }: { docked?: boolean }) => (
    <div data-testid="navigator" data-docked={docked ? 'true' : undefined} />
  ),
}));
vi.mock('./UnifiedToolbar', () => ({ UnifiedToolbar: () => null }));
vi.mock('./CanvasToolbar', () => ({ CanvasToolbar: () => null }));
vi.mock('./StatusBar', () => ({ StatusBar: () => null }));
vi.mock('./FileViewerContent', () => ({ FileViewerContent: () => <div data-testid="file" /> }));
vi.mock('./home/DocumentsHome', () => ({ DocumentsHome: () => null }));
vi.mock('./SettingsModal', () => ({ SettingsModal: () => null }));
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('./ShapeSearchPanel', () => ({ ShapeSearchPanel: () => null }));
const whiteboard = vi.hoisted(() => ({ canBeDrawn: true }));
vi.mock('./Whiteboard', () => ({
  Whiteboard: () => {
    if (!whiteboard.canBeDrawn) throw new Error('a note that can’t be drawn');
    return null;
  },
}));
vi.mock('./pages/PageStrip', () => ({ PageStrip: () => null }));
vi.mock('./pages/PagesOverlay', () => ({ PagesOverlay: () => null }));
vi.mock('./integrations/MirrorDialogsHost', () => ({ MirrorDialogsHost: () => null }));
const session = vi.hoisted(() => ({ isGuest: true, start: vi.fn() }));
vi.mock('../guest/guestSession', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../guest/guestSession')>()),
  isGuestSession: () => session.isGuest,
}));
vi.mock('../api/startSession', () => ({ startSession: session.start }));
vi.mock('../hooks/useAutoSave', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hooks/useAutoSave')>()),
  useAutoSaveInstall: () => {},
}));
vi.mock('../collaboration/useCollaborationSync', () => ({
  useCollaborationSync: () => {},
  isRemoteSyncInProgress: () => false,
}));
vi.mock('../services/relayListAutoRefresh', () => ({ registerRelayListAutoRefresh: () => () => {} }));

import App from './App';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';

const initialPreferences = useUIPreferencesStore.getState();
const initialSession = useSessionStore.getState();

interface Arrangement {
  focus?: RelaxedFocus;
  dock?: Partial<Record<PanelId, DockSide>>;
  show?: PanelId[];
  hide?: PanelId[];
  pin?: PanelId[];
}

/** Render App in `mode`, arranged as asked, on a wide desktop window. */
async function renderIn(mode: LayoutMode, arrangement: Arrangement = {}) {
  const prefs = useUIPreferencesStore.getState();
  prefs.setDefaultLayout(mode);
  for (const [panel, side] of Object.entries(arrangement.dock ?? {})) prefs.setPanelDockFor(mode, panel as PanelId, side);
  for (const panel of arrangement.show ?? []) prefs.setPanelVisibleFor(mode, panel, true);
  for (const panel of arrangement.hide ?? []) prefs.setPanelVisibleFor(mode, panel, false);
  for (const panel of arrangement.pin ?? []) prefs.togglePinFor(mode, panel);
  useSessionStore.setState({ relaxedFocus: arrangement.focus ?? 'write' });
  const view = render(<App />);
  await act(async () => {});
  return view.container;
}

/** The region elements in document order: what's left of what. */
function order(container: HTMLElement): string[] {
  const main = container.querySelector('.app-main');
  if (!main) return [];
  const marks: string[] = [];
  main.querySelectorAll('[data-testid]').forEach((el) => marks.push(el.getAttribute('data-testid')!));
  return marks;
}

describe('App layout regions (DSK-52)', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  });

  beforeEach(() => {
    useUIPreferencesStore.setState(initialPreferences, true);
    useSessionStore.setState(initialSession, true);
  });

  afterEach(() => {
    cleanup();
  });

  it('stays when the whiteboard can’t be drawn', async () => {
    // What a note holds comes with the document, which opens again at the next start.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    whiteboard.canBeDrawn = false;
    try {
      const page = await renderIn('relaxed', { focus: 'split' });
      expect(order(page)).toEqual(['document-editor', 'canvas']);
      expect(page.textContent).toContain('Whiteboard encountered an error');
    } finally {
      whiteboard.canBeDrawn = true;
      vi.restoreAllMocks();
    }
  });

  describe('Relaxed: the writing is the primary region', () => {
    it('write: the reading column, with the canvas collapsed', async () => {
      const page = await renderIn('relaxed', { focus: 'write' });
      const writing = page.querySelector('.document-area-wrapper')!;
      expect(writing).not.toBeNull();
      expect(writing.className).not.toContain('is-collapsed');
      expect(writing.querySelector('[data-testid="document-editor"]')!.getAttribute('data-presentation')).toBe('reading');
      const canvas = page.querySelector('.canvas-area-wrapper')!;
      expect(canvas.className).toContain('is-collapsed');
      expect(canvas.className).not.toContain('canvas-area-wrapper--secondary');
    });

    it('split: the writing and a secondary canvas side by side, with a handle between', async () => {
      const page = await renderIn('relaxed', { focus: 'split' });
      expect(page.querySelector('.document-area-wrapper')!.className).toContain('document-area-wrapper--split');
      const canvas = page.querySelector('.canvas-area-wrapper')!;
      expect(canvas.className).toContain('canvas-area-wrapper--secondary');
      expect(canvas.className).not.toContain('is-collapsed');
      expect(order(page)).toEqual(['document-editor', 'canvas']);
    });

    it('diagram: the canvas takes over and the writing collapses, still mounted', async () => {
      const page = await renderIn('relaxed', { focus: 'diagram' });
      expect(page.querySelector('.document-area-wrapper')!.className).toContain('is-collapsed');
      expect(page.querySelector('[data-testid="document-editor"]')).not.toBeNull();
      const canvas = page.querySelector('.canvas-area-wrapper')!;
      expect(canvas.className).not.toContain('is-collapsed');
      expect(canvas.className).not.toContain('canvas-area-wrapper--secondary');
    });

    it('shows Properties as a railless overlay that follows the selection, never over the writing', async () => {
      useSessionStore.setState({ propertiesRequested: true, selectedIds: new Set(['a']) });
      let page = await renderIn('relaxed', { focus: 'diagram' });
      useSessionStore.setState({ propertiesRequested: true, selectedIds: new Set(['a']) });
      await act(async () => {});
      const overlay = page.querySelector('.flyout-panel')!;
      expect(overlay.className).toContain('flyout-panel-no-rail');
      expect(overlay.className).toContain('flyout-panel-side-right');
      cleanup();
      useSessionStore.setState(initialSession, true);
      page = await renderIn('relaxed', { focus: 'write' });
      useSessionStore.setState({ propertiesRequested: true, selectedIds: new Set(['a']) });
      await act(async () => {});
      expect(page.querySelector('.flyout-panel')).toBeNull();
    });

    it('never docks Properties; Layers, when shown, floats over the canvas', async () => {
      let page = await renderIn('relaxed', { focus: 'diagram' });
      expect(page.querySelector('[data-testid="properties"]')).toBeNull();
      expect(page.querySelector('[data-testid="layers"]')).toBeNull();
      cleanup();
      useUIPreferencesStore.setState(initialPreferences, true);
      page = await renderIn('relaxed', { focus: 'diagram', show: ['properties', 'layers'] });
      expect(page.querySelector('[data-testid="properties"]')).toBeNull();
      expect(page.querySelector('[data-testid="layers"]')!.closest('.canvas-area-wrapper')).not.toBeNull();
    });
  });

  describe('the canvas-first layouts', () => {
    it('Power: the writing docked beside a dominant canvas, Properties with Layers as its tab, docked (no fly-out)', async () => {
      const page = await renderIn('power');
      expect(page.querySelector('.document-area-wrapper')).toBeNull();
      const canvas = page.querySelector('.canvas-area-wrapper')!;
      expect(canvas.className).toBe('canvas-area-wrapper');
      expect(page.querySelector('[data-testid="document-editor"]')!.getAttribute('data-presentation')).toBe('docked');
      expect(order(page)).toEqual(['document-editor', 'canvas', 'properties']);
      const properties = page.querySelector('[data-testid="properties"]')!;
      expect(properties.getAttribute('data-layers-tab')).toBe('true');
      expect(properties.closest('.flyout-panel')).toBeNull();
    });

    it('Designer: an unpinned Properties is a collapsed fly-out on its side; pinned, it docks', async () => {
      let page = await renderIn('designer');
      const flyout = page.querySelector('.flyout-panel')!;
      expect(flyout.className).toContain('flyout-panel-collapsed');
      expect(flyout.className).toContain('flyout-panel-side-right');
      expect([...flyout.querySelectorAll('.flyout-panel-rail-label')].map((el) => el.textContent)).toEqual(['Properties', 'Layers']);
      expect(flyout.compareDocumentPosition(page.querySelector('[data-testid="canvas"]')!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
      expect(page.querySelector('[data-testid="properties"]')).toBeNull();
      cleanup();
      useUIPreferencesStore.setState(initialPreferences, true);
      page = await renderIn('designer', { pin: ['properties'] });
      expect(page.querySelector('.flyout-panel')).toBeNull();
      expect(page.querySelector('[data-testid="properties"]')!.getAttribute('data-layers-tab')).toBe('true');
      cleanup();
      useUIPreferencesStore.setState(initialPreferences, true);
      page = await renderIn('designer', { dock: { properties: 'left', layers: 'left' } });
      expect(page.querySelector('.flyout-panel')!.className).toContain('flyout-panel-side-left');
    });

    it('Properties docks on the side asked for, the left one marked for its styles', async () => {
      let page = await renderIn('power', { dock: { properties: 'left', layers: 'left' } });
      expect(order(page)).toEqual(['document-editor', 'properties', 'canvas']);
      expect(page.querySelector('[data-testid="properties"]')!.className).toBe('property-panel-left-dock');
      cleanup();
      useUIPreferencesStore.setState(initialPreferences, true);
      page = await renderIn('power', { dock: { properties: 'right' } });
      expect(order(page)).toEqual(['document-editor', 'canvas', 'properties']);
      expect(page.querySelector('[data-testid="properties"]')!.className).toBe('');
    });

    it('Layers on the other side from Properties gets a panel of its own there', async () => {
      const page = await renderIn('power', { dock: { properties: 'left' } });
      expect(order(page)).toEqual(['document-editor', 'properties', 'canvas', 'layers']);
      expect(page.querySelector('[data-testid="properties"]')!.getAttribute('data-layers-tab')).toBe('false');
    });

    it('Layers gets a panel of its own when Properties is hidden', async () => {
      const page = await renderIn('power', { hide: ['properties'] });
      expect(page.querySelector('[data-testid="properties"]')).toBeNull();
      expect(order(page)).toEqual(['document-editor', 'canvas', 'layers']);
    });

    it('a hidden writing panel leaves the canvas alone, with a rail to bring the writing back', async () => {
      const page = await renderIn('power', { hide: ['document'] });
      expect(page.querySelector('[data-testid="document-editor"]')).toBeNull();
      expect(order(page)[0]).toBe('canvas');
    });
  });
});

describe('the Pages sidebar docked (DSK-301)', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
  });

  beforeEach(() => {
    useUIPreferencesStore.setState(initialPreferences, true);
    useSessionStore.setState(initialSession, true);
  });

  afterEach(() => {
    cleanup();
  });

  it('is told it is docked, so a pinned one can offer Unpin', async () => {
    const page = await renderIn('technician', { show: ['navigator'], pin: ['navigator'] });
    const sidebar = page.querySelector('[data-testid="navigator"]');
    expect(sidebar).not.toBeNull();
    expect(sidebar!.getAttribute('data-docked')).toBe('true');
    expect(sidebar!.closest('.docked-panel')).not.toBeNull();
  });

  describe('a docked file', () => {
    const manual = { blobRef: 'blob://a', fileName: 'manual.pdf', mimeType: 'application/pdf', label: '' } as never;
    const openFrom = async (surface: 'prose' | 'canvas') => {
      if (surface === 'prose') act(() => useSessionStore.getState().openFileViewerFor(manual));
      else {
        useDocumentStore.setState({ shapes: { f1: { ...manual as object, id: 'f1', type: 'file' } as never } });
        act(() => useSessionStore.getState().openFileViewer('f1'));
      }
      await act(async () => {});
    };
    const canvas = (page: HTMLElement) => page.querySelector('.canvas-area-wrapper')!;
    afterEach(() => useDocumentStore.setState({ shapes: {} }));

    it('is a pane beside the writing in Write', async () => {
      const page = await renderIn('relaxed', { focus: 'write' });
      await openFrom('prose');
      expect(page.querySelector('.app-main > .file-pane [data-testid="file"]')).not.toBeNull();
      expect(order(page).slice(-1)).toEqual(['file']);
      expect(page.querySelector('.document-area-wrapper')!.className).toContain('document-area-wrapper--split');
      expect(page.querySelector('.document-area-wrapper')!.className).not.toContain('is-collapsed');
    });

    it('takes the canvas’s place in Split, and gives it back as it was', async () => {
      const page = await renderIn('relaxed', { focus: 'split' });
      const engine = page.querySelector('[data-testid="canvas"]');
      await openFrom('prose');
      expect(canvas(page).className).toContain('is-collapsed');
      expect(page.querySelector('[data-testid="canvas"]'), 'still mounted').toBe(engine);
      expect(page.querySelector('.file-pane')).not.toBeNull();

      act(() => useSessionStore.getState().closeFileViewer());
      expect(canvas(page).className).not.toContain('is-collapsed');
      expect(canvas(page).className).toContain('canvas-area-wrapper--secondary');
      expect(page.querySelector('[data-testid="canvas"]')).toBe(engine);
    });

    it('has room beside a canvas that was made wide, which gives way', async () => {
      useUIPreferencesStore.setState({ relaxedSplitCanvasWidth: 960 });
      const page = await renderIn('relaxed', { focus: 'split' });
      expect((canvas(page) as HTMLElement).style.flex).toBe('0 1 960px');
    });

    it('sits beside the canvas it was opened from', async () => {
      const page = await renderIn('relaxed', { focus: 'diagram' });
      await openFrom('canvas');
      expect(canvas(page).className).not.toContain('is-collapsed');
      expect(canvas(page).className).toContain('canvas-area-wrapper--secondary');
      expect(page.querySelector('.file-pane')).not.toBeNull();
    });

    it.each([
      [1439, 'takes the place of'],
      [1440, 'sits beside'],
    ])('in a window %i px wide, %s the canvas it was opened from in Split', async (width, where) => {
      const wide = vi.spyOn(window, 'matchMedia').mockImplementation((query) => {
        const least = /^\(min-width: (\d+)px\)$/.exec(query);
        return { matches: least !== null && width >= Number(least[1]), addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
      });
      const page = await renderIn('relaxed', { focus: 'split' });
      await openFrom('canvas');
      expect(page.querySelector('.file-pane')).not.toBeNull();
      expect(canvas(page).className.includes('is-collapsed')).toBe(where === 'takes the place of');
      wide.mockRestore();
    });

    it('takes the canvas’s place beside the docked writing, whose handle resizes both', async () => {
      const page = await renderIn('technician');
      await openFrom('prose');
      expect(canvas(page).className).toContain('is-collapsed');
      const pane = page.querySelector('.file-pane')!;
      expect(pane.previousElementSibling!.className).not.toContain('relaxed-split-gutter');
    });

    it('moves beside the canvas when the canvas is asked for alone', async () => {
      const page = await renderIn('relaxed', { focus: 'split' });
      await openFrom('prose');
      act(() => useSessionStore.getState().setRelaxedFocus('diagram'));
      expect(page.querySelector('.file-pane')).not.toBeNull();
      expect(canvas(page).className).not.toContain('is-collapsed');
    });

    it.each<[string, () => void]>([
      ['Split', () => useSessionStore.getState().setRelaxedFocus('split')],
      ['a layout with both', () => useUIPreferencesStore.getState().setDefaultLayout('technician')],
    ])('closes when %s is asked for, rather than cover its canvas', async (_view, ask) => {
      const page = await renderIn('relaxed', { focus: 'write' });
      await openFrom('prose');
      expect(page.querySelector('.file-pane')).not.toBeNull();
      await act(async () => ask());
      expect(page.querySelector('.file-pane')).toBeNull();
      expect(canvas(page).className).not.toContain('is-collapsed');
    });
  });
});

it('starts the session with how somebody came from the website', () => {
  session.isGuest = false;
  const arrival = { signedIn: true, workspaceName: 'Harbour Survey', importIntent: null } as const;
  render(<App arrival={arrival} />);
  session.isGuest = true;
  expect(session.start).toHaveBeenCalledExactlyOnceWith(arrival, expect.any(Function));
});
