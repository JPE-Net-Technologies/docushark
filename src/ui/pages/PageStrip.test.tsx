/**
 * The page strip (DSK-263): every page in one row, writing pages then
 * diagrams; tabs lit while their page is on screen; "+ Page" asks which kind;
 * All pages with search; and each kind's tabs as before (DSK-260): names from
 * headings, one page menu, Delete with Undo, F2, one tab stop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const hubState = vi.hoisted(() => ({ hub: null, ensureLoaded: vi.fn(async () => {}) }));

vi.mock('../../store/integrationHubStore', () => {
  const state = hubState;
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => (id === 'notion' ? 'Notion' : id),
    workspaceIntegrationState: () => null,
  };
});

import { PageStrip } from './PageStrip';
import { RENAME_PAGE } from './renamePage';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { usePageStore } from '../../store/pageStore';
import { useDocumentStore } from '../../store/documentStore';
import { useNotificationStore } from '../../store/notificationStore';
import { usePendingPageDeletes } from '../../store/pendingPageDeleteStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { resolvePanelState } from '../layout/modes';
import { createPage as makeDiagram } from '../../types/Document';

const setWindow = (width: number, height = 800) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
};

const prose = () => useRichTextPagesStore.getState();
const canvas = () => usePageStore.getState();
const session = () => useSessionStore.getState();
const tabs = () => screen.getAllByRole('tab');
const ofKind = (kind: 'prose' | 'canvas') => tabs().filter((t) => t.dataset['tabKey']?.startsWith(`${kind}:`));
const names = (list: HTMLElement[]) => list.map((t) => t.querySelector('.page-tab-name')?.textContent);
const tabNamed = (name: string) => screen.getByRole('tab', { name });
const openMenuOf = (label: string) => fireEvent.click(screen.getByLabelText(`${label}: page menu`));
const menuItems = () => screen.getAllByRole('menuitem').map((i) => i.textContent?.trim());
const lit = () => tabs().filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.getAttribute('aria-label'));
const lastToast = () => {
  const { notifications } = useNotificationStore.getState();
  return notifications[notifications.length - 1]!;
};
const documentVisible = () => {
  const prefs = useUIPreferencesStore.getState();
  const mode = prefs.layout.defaultMode;
  return resolvePanelState(mode, 'document', prefs.layout.modeOverrides[mode]?.document).visible;
};

let first = '';
let flow = '';

beforeEach(() => {
  setWindow(1280);
  hubState.ensureLoaded.mockClear();
  useNotificationStore.getState().dismissAll();
  usePendingPageDeletes.setState({ pending: {} });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  session().setRelaxedFocus('write');
  useSessionStore.setState({ lastSurface: null, editorFullscreen: false, pagesOverlayOpen: false });

  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  prose().createPage('Prose', undefined, 'p1');
  prose().createPage('Requirements', undefined, 'p2');
  prose().createPage('Prose p.3', undefined, 'p3');
  prose().updatePageContent('p1', '<h1>Overview</h1><p>text</p>');
  prose().updatePageContent('p2', '<h2>Goals</h2>');
  prose().updatePageContent('p3', '<p>no heading here</p>');
  prose().setActivePage('p1');

  canvas().reset();
  useDocumentStore.getState().clear();
  first = canvas().createPage(); // "Canvas", opens on creation
  flow = canvas().createPage('Flow');
});

afterEach(() => {
  cleanup();
  setWindow(1024, 768);
});

describe('the page strip', () => {
  it('shows every page in one row: writing pages, a divider, then diagrams', () => {
    render(<PageStrip />);
    expect(screen.getByRole('tablist', { name: 'Pages' })).toBeTruthy();
    expect(tabs().map((t) => t.getAttribute('aria-label'))).toEqual([
      'Overview',
      'Requirements',
      'Page 3',
      'Diagram 1',
      'Flow',
    ]);
    const divider = document.querySelector('.page-strip-divider')!;
    expect(divider.previousElementSibling?.className).toContain('page-tab-end-drop');
    expect(divider.nextElementSibling?.getAttribute('aria-label')).toBe('Diagram 1');
  });

  it('starts loading the integration hub on mount, so "+ Page" knows the sources', () => {
    render(<PageStrip />);
    expect(hubState.ensureLoaded).toHaveBeenCalledTimes(1);
  });

  it('lights the tab of the page on screen, and both where the text and the canvas show', () => {
    const view = render(<PageStrip />);
    expect(lit()).toEqual(['Overview']);
    expect(screen.getByRole('tablist').getAttribute('aria-multiselectable')).toBeNull();

    act(() => session().setRelaxedFocus('split'));
    expect(lit()).toEqual(['Overview', 'Diagram 1']);
    expect(screen.getByRole('tablist').getAttribute('aria-multiselectable')).toBe('true');

    act(() => session().setRelaxedFocus('diagram'));
    expect(lit()).toEqual(['Diagram 1']);
    view.unmount();
  });

  it('puts the diagram’s tab out while a docked file is in the canvas’s place', () => {
    const manual = { blobRef: 'a', sourceId: 'a', fileName: 'manual.pdf', mimeType: 'application/pdf' } as never;
    act(() => session().setRelaxedFocus('split'));
    render(<PageStrip />);
    expect(lit()).toEqual(['Overview', 'Diagram 1']);
    act(() => session().openFileViewerFor(manual));
    expect(lit()).toEqual(['Overview']);
    act(() => session().closeFileViewer());
    expect(lit()).toEqual(['Overview', 'Diagram 1']);
  });

  it('opens a page in the view it needs: a diagram switches Relaxed to the canvas', () => {
    render(<PageStrip />);
    fireEvent.click(tabNamed('Flow'));
    expect(canvas().activePageId).toBe(flow);
    expect(session().relaxedFocus).toBe('diagram');
    expect(lit()).toEqual(['Flow']);

    fireEvent.click(tabNamed('Requirements'));
    expect(session().relaxedFocus).toBe('write');
    expect(lit()).toEqual(['Requirements']);
  });

  it('in Designer, a writing page opens the document panel; both tabs light up', () => {
    useUIPreferencesStore.getState().setDefaultLayout('designer');
    render(<PageStrip />);
    expect(documentVisible()).toBe(false);
    expect(lit()).toEqual(['Diagram 1']);

    fireEvent.click(tabNamed('Requirements'));
    expect(documentVisible()).toBe(true);
    expect(lit()).toEqual(['Requirements', 'Diagram 1']);
  });

  it('keeps one tab stop, on the current page, across both kinds', () => {
    render(<PageStrip />);
    expect(tabs().filter((t) => t.tabIndex === 0).map((t) => t.getAttribute('aria-label'))).toEqual(['Overview']);
    fireEvent.click(tabNamed('Flow'));
    expect(tabs().filter((t) => t.tabIndex === 0).map((t) => t.getAttribute('aria-label'))).toEqual(['Flow']);

    // The arrows cross the divider.
    const pageThree = tabNamed('Page 3');
    pageThree.focus();
    fireEvent.keyDown(pageThree, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabNamed('Diagram 1'));
    fireEvent.keyDown(tabNamed('Diagram 1'), { key: 'Enter' });
    expect(canvas().activePageId).toBe(first);
  });

  it('"+ Page" asks which kind, and opens the page it adds', () => {
    render(<PageStrip />);
    const add = screen.getByRole('button', { name: 'Add a page' });
    expect(add.textContent).toContain('Page');
    fireEvent.click(add);
    expect(menuItems()).toEqual(['Writing page', 'Diagram']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Diagram' }));
    expect(canvas().pageOrder).toHaveLength(3);
    expect(canvas().activePageId).toBe(canvas().pageOrder[2]);
    expect(session().relaxedFocus).toBe('diagram');

    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Writing page' }));
    expect(prose().pageOrder).toHaveLength(4);
    expect(prose().activePageId).toBe(prose().pageOrder[3]);
    expect(session().relaxedFocus).toBe('write');
  });

  it('All pages lists every page under its kind, finds one by name, and opens it', () => {
    render(<PageStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'All pages' }));
    const list = screen.getByRole('listbox', { name: 'Pages' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Overview',
      'Requirements',
      'Page 3',
      'Diagram 1',
      'Flow',
    ]);
    expect(list.textContent).toContain('Writing');
    expect(list.textContent).toContain('Diagrams');

    const search = screen.getByRole('combobox', { name: 'Find a page' });
    fireEvent.change(search, { target: { value: 'fl' } });
    expect(within(list).getAllByRole('option').map((o) => o.querySelector('.all-pages-label')?.textContent)).toEqual([
      'Flow',
    ]);
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(canvas().activePageId).toBe(flow);
  });

  it('All pages moves with the arrow keys and closes on Escape, back to its button', () => {
    render(<PageStrip />);
    const button = screen.getByRole('button', { name: 'All pages' });
    fireEvent.click(button);
    const search = screen.getByRole('combobox', { name: 'Find a page' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    const active = search.getAttribute('aria-activedescendant')!;
    expect(document.getElementById(active)?.textContent).toBe('Page 3');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('renames inline when asked from anywhere (F2), and gives focus back', () => {
    render(<PageStrip />);
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    const event = new CustomEvent(RENAME_PAGE, { detail: { kind: 'canvas', id: flow }, cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    const input = screen.getByLabelText('Page name');
    fireEvent.change(input, { target: { value: 'Sequence' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(canvas().pages[flow]?.name).toBe('Sequence');
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it('leaves a rename it can’t do inline to the dialog', () => {
    render(<PageStrip />);
    const event = new CustomEvent(RENAME_PAGE, { detail: { kind: 'prose', id: 'missing' }, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('ends with full screen for the text in Relaxed, while the text is on screen', () => {
    const view = render(<PageStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(session().editorFullscreen).toBe(true);
    act(() => session().setEditorFullscreen(false));

    act(() => session().setRelaxedFocus('diagram'));
    expect(screen.queryByRole('button', { name: 'Full screen' })).toBeNull();
    view.unmount();

    // The docked layouts have it in the document panel's header instead.
    useUIPreferencesStore.getState().setDefaultLayout('technician');
    render(<PageStrip />);
    expect(screen.queryByRole('button', { name: 'Full screen' })).toBeNull();
  });

  it('shows the pages in the sidebar instead: docked where the window is wide, over the page where it isn’t', () => {
    const view = render(<PageStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'Pages sidebar' }));
    const prefs = useUIPreferencesStore.getState();
    expect(prefs.layout.modeOverrides.relaxed.navigator?.visible).toBe(true);
    expect(session().pagesOverlayOpen).toBe(false);
    view.unmount();

    prefs.setPanelVisibleFor('relaxed', 'navigator', false);
    setWindow(900);
    render(<PageStrip />);
    const button = screen.getByRole('button', { name: 'Pages sidebar' });
    fireEvent.click(button);
    expect(session().pagesOverlayOpen).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(useUIPreferencesStore.getState().layout.modeOverrides.relaxed.navigator?.visible).toBe(false);
  });
});

describe('a writing page and a diagram with the same id', () => {
  // Pages made by an agent or an import carry their own ids, so the kinds can share one.
  beforeEach(() => {
    usePageStore.setState({ pages: { p1: makeDiagram('Shared', 'p1') }, pageOrder: ['p1'], activePageId: 'p1' });
  });

  it('are two tabs, each opening its own page', () => {
    render(<PageStrip />);
    expect(tabs().map((t) => t.dataset['tabKey'])).toEqual(['prose:p1', 'prose:p2', 'prose:p3', 'canvas:p1']);
    expect(lit()).toEqual(['Overview']);
    fireEvent.click(tabNamed('Shared'));
    expect(session().relaxedFocus).toBe('diagram');
    expect(lit()).toEqual(['Shared']);
    // Back to the writing page of the same id: the strip keeps them apart.
    fireEvent.click(tabNamed('Overview'));
    expect(lit()).toEqual(['Overview']);
  });

  it('rename the page asked for, not its namesake', () => {
    render(<PageStrip />);
    act(() => {
      window.dispatchEvent(new CustomEvent(RENAME_PAGE, { detail: { kind: 'canvas', id: 'p1' }, cancelable: true }));
    });
    const input = screen.getByLabelText('Page name') as HTMLInputElement;
    expect(input.value).toBe('Shared');
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(canvas().pages['p1']?.name).toBe('Renamed');
    expect(prose().pages['p1']?.name).toBe('Prose');
  });
});

describe('the writing tabs in the strip', () => {
  it('name a default-named page from its first heading and keep a chosen name', () => {
    render(<PageStrip />);
    // A tab names itself: Chrome gave these tabs no name from their content.
    expect(ofKind('prose').map((t) => t.getAttribute('aria-label'))).toEqual(['Overview', 'Requirements', 'Page 3']);
    expect(names(ofKind('prose'))).toEqual(['Overview', 'Requirements', 'Page 3']);
  });

  it("offer rename, color, subpages, duplicate and delete in a page's menu", () => {
    render(<PageStrip />);
    openMenuOf('Overview');
    expect(menuItems()).toEqual(['Rename', expect.stringContaining('Color'), 'Add a subpage', 'Duplicate', 'Subpage of…', 'Delete page']);
  });

  it('duplicate opens a copy of the page with its text, right after it', () => {
    render(<PageStrip />);
    openMenuOf('Overview');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    const order = prose().pageOrder;
    expect(order).toHaveLength(4);
    expect(prose().pages[order[1]!]?.content).toBe('<h1>Overview</h1><p>text</p>');
    expect(tabNamed('Overview (Copy)').getAttribute('aria-selected')).toBe('true');
  });

  it("give a mirrored page its source's actions instead of rename and color", () => {
    useRichTextPagesStore.setState((s) => ({
      pages: {
        ...s.pages,
        p2: {
          ...s.pages['p2']!,
          mirror: { provider: 'notion', externalId: 'x', url: 'https://notion.so/x', version: 'v', syncedAt: 1 },
        },
      },
    }));
    render(<PageStrip />);
    openMenuOf('Requirements');
    expect(menuItems()).toEqual([
      'Duplicate',
      'Refresh from source',
      'Add subpages…',
      'Open in Notion',
      'Detach from Notion',
      'Delete page',
    ]);
  });

  it('delete with Undo', () => {
    render(<PageStrip />);
    openMenuOf('Requirements');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page' }));
    expect(names(ofKind('prose'))).toEqual(['Overview', 'Page 3']);
    expect(prose().pages['p2']).toBeDefined();

    act(() => lastToast().onAction!());
    expect(names(ofKind('prose'))).toEqual(['Overview', 'Requirements', 'Page 3']);
  });

  it('rename with F2 on the tab, then carry on from the tab', () => {
    render(<PageStrip />);
    const tab = () => tabNamed('Page 3');
    fireEvent.keyDown(tab(), { key: 'F2' });
    fireEvent.keyDown(screen.getByLabelText('Page name'), { key: 'Escape' });
    expect(prose().pages['p3']?.name).toBe('Prose p.3');
    expect(document.activeElement).toBe(tab());

    fireEvent.keyDown(tab(), { key: 'F2' });
    const input = screen.getByLabelText('Page name');
    fireEvent.change(input, { target: { value: 'Data model' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(prose().pages['p3']?.name).toBe('Data model');
    expect(document.activeElement).toBe(tabNamed('Data model'));
  });

  it("a focused tab's F2 doesn't reach the window, where it would rename the open page", () => {
    render(<PageStrip />);
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    fireEvent.keyDown(tabNamed('Page 3'), { key: 'F2' });
    window.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });
});

describe('the diagram tabs in the strip', () => {
  it('call a default-named diagram "Diagram N" and keep a chosen name', () => {
    render(<PageStrip />);
    expect(ofKind('canvas').map((t) => t.getAttribute('aria-label'))).toEqual(['Diagram 1', 'Flow']);
    expect(names(ofKind('canvas'))).toEqual(['Diagram 1', 'Flow']);
  });

  it("open a page's menu from the ⋯ on its tab, no right-click needed", () => {
    render(<PageStrip />);
    openMenuOf('Flow');
    expect(menuItems()).toEqual(['Rename', 'Duplicate', 'Delete page']);
  });

  it('open the menu from the keyboard, under the tab, and come back to the tab on Escape', () => {
    render(<PageStrip />);
    tabNamed('Flow').focus();
    fireEvent.keyDown(tabNamed('Flow'), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menuitem', { name: 'Delete page' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(tabNamed('Flow'));

    fireEvent.keyDown(tabNamed('Flow'), { key: 'ContextMenu' });
    expect(screen.getByRole('menuitem', { name: 'Delete page' })).toBeTruthy();
  });

  it('open the same menu from a right-click', () => {
    render(<PageStrip />);
    fireEvent.contextMenu(tabNamed('Flow'), { clientX: 40, clientY: 20 });
    expect(screen.getByRole('menuitem', { name: 'Delete page' })).toBeTruthy();
  });

  it('delete with Undo: the tab goes at once, the page only when the Undo window ends', () => {
    render(<PageStrip />);
    openMenuOf('Flow');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page' }));
    expect(screen.queryByRole('tab', { name: 'Flow' })).toBeNull();
    expect(canvas().pages[flow]).toBeDefined();
    expect(lastToast()).toMatchObject({ message: '“Flow” deleted', actionLabel: 'Undo' });

    act(() => lastToast().onAction!());
    expect(tabNamed('Flow')).toBeTruthy();
  });

  it("won't delete the last diagram", () => {
    canvas().deletePage(flow);
    render(<PageStrip />);
    openMenuOf('Diagram 1');
    expect(screen.getByRole('menuitem', { name: 'Delete page' }).hasAttribute('disabled')).toBe(true);
  });

  it('rename with F2; unchanged text leaves the default name as it is', () => {
    render(<PageStrip />);
    fireEvent.keyDown(tabNamed('Diagram 1'), { key: 'F2' });
    const input = screen.getByLabelText('Page name') as HTMLInputElement;
    expect(input.value).toBe('Diagram 1');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(canvas().pages[first]?.name).toBe('Canvas');

    fireEvent.keyDown(tabNamed('Diagram 1'), { key: 'F2' });
    const again = screen.getByLabelText('Page name');
    fireEvent.change(again, { target: { value: 'Data model' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(canvas().pages[first]?.name).toBe('Data model');
    // The keys carry on from the tab, not from the page body.
    expect(document.activeElement).toBe(tabNamed('Data model'));

    fireEvent.keyDown(tabNamed('Data model'), { key: 'F2' });
    const third = screen.getByLabelText('Page name');
    fireEvent.change(third, { target: { value: 'Discarded' } });
    fireEvent.keyDown(third, { key: 'Escape' });
    expect(canvas().pages[first]?.name).toBe('Data model');
    expect(document.activeElement).toBe(tabNamed('Data model'));
  });

  it('duplicate opens the copy, in the canvas', () => {
    render(<PageStrip />);
    openMenuOf('Flow');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    expect(canvas().pageOrder).toHaveLength(3);
    expect(tabNamed('Flow (Copy)').getAttribute('aria-selected')).toBe('true');
    expect(session().relaxedFocus).toBe('diagram');
  });
});
