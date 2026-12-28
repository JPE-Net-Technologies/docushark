/**
 * The Navigator's page lists (DSK-260): rows named as the tabs are, Delete
 * with Undo instead of a confirmation, and reordering that keeps a page still
 * waiting out its Undo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../store/integrationHubStore', () => {
  const state = { hub: null, ensureLoaded: async () => {} };
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => id,
    workspaceIntegrationState: () => null,
  };
});

import { NavigatorPanel } from './NavigatorPanel';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { useDocumentStore } from '../store/documentStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePendingPageDeletes } from '../store/pendingPageDeleteStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';

let c1 = '';
let c2 = '';
let c3 = '';

beforeEach(() => {
  useNotificationStore.getState().dismissAll();
  usePendingPageDeletes.setState({ pending: {} });
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.setState({ relaxedFocus: 'write', lastSurface: null, editorFullscreen: false, pagesOverlayOpen: false });
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  const prose = useRichTextPagesStore.getState();
  prose.createPage('Prose', undefined, 'p1');
  prose.createPage('Prose p.2', undefined, 'p2');
  prose.updatePageContent('p1', '<h1>Overview</h1>');
  prose.setActivePage('p1');

  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  c1 = usePageStore.getState().createPage('One');
  c2 = usePageStore.getState().createPage('Two');
  c3 = usePageStore.getState().createPage('Three');
});

afterEach(() => {
  cleanup();
  closeDocument();
});

const rowNames = () => Array.from(document.querySelectorAll('.navigator-row-name')).map((el) => el.textContent);

describe('the Navigator', () => {
  it('names rows as the tabs do', () => {
    render(<NavigatorPanel />);
    expect(rowNames()).toEqual(['Overview', 'Page 2', 'One', 'Two', 'Three']);
  });

  it('deletes a page with Undo, not a confirmation', () => {
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Page 2' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page' }));
    expect(rowNames()).toEqual(['Overview', 'One', 'Two', 'Three']);
    expect(useRichTextPagesStore.getState().pages['p2']).toBeDefined();
    const { notifications } = useNotificationStore.getState();
    expect(notifications[notifications.length - 1]).toMatchObject({ actionLabel: 'Undo' });
  });

  it('keeps a diagram waiting out its Undo when the others are reordered', () => {
    usePendingPageDeletes.setState({ pending: { [c2]: { kind: 'canvas', toastId: 't', wasActive: false } } });
    render(<NavigatorPanel />);
    const threeRow = screen.getByRole('button', { name: 'Three' }).closest('.navigator-block-inner')!;
    fireEvent.keyDown(threeRow.querySelector('.navigator-drag-handle')!, { key: 'ArrowUp' });
    expect(usePageStore.getState().pageOrder).toEqual([c3, c1, c2]);
  });

  it('offers to refresh the pages from their source only where they can be edited', () => {
    useRichTextPagesStore.getState().setPageMirror('p2', { provider: 'notion', externalId: 'n1', syncedAt: 1 });
    const refresh = () => screen.queryByTitle('Refresh every notion page from its source');
    act(openEditableDocument);
    render(<NavigatorPanel />);
    expect(refresh()).not.toBeNull();
    act(() => openReadOnlyDocument('not-here-yet'));
    expect(refresh()).toBeNull();
  });
});

describe('subpages in the Navigator (DSK-262)', () => {
  it("adds a subpage from a page's menu and shows it under the page", () => {
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Overview' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add a subpage' }));
    const { pageOrder, pages, activePageId } = useRichTextPagesStore.getState();
    const added = pageOrder[1]!;
    expect(pages[added]?.parentId).toBe('p1');
    expect(activePageId).toBe(added);
    // The tree shows it under Overview, before Page 2.
    expect(rowNames().slice(0, 3)).toEqual(['Overview', 'Page 3', 'Page 2']);
  });

  it('makes a page a subpage of another, and deletes a page with its subpages', () => {
    useRichTextPagesStore.getState().createPage('Appendix', undefined, 'p3');
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Page 2' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Subpage of/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '“Overview”' }));
    expect(useRichTextPagesStore.getState().pages['p2']?.parentId).toBe('p1');

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Overview' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page and its 1 subpage' }));
    expect(rowNames()).toEqual(['Appendix', 'One', 'Two', 'Three']);
    const { notifications } = useNotificationStore.getState();
    expect(notifications[notifications.length - 1]?.message).toBe('“Overview” and 1 subpage deleted');
  });
});

describe('the Pages sidebar (DSK-263)', () => {
  const litRows = () =>
    Array.from(document.querySelectorAll('.navigator-row.active .navigator-row-name')).map((el) => el.textContent);

  it('is called Pages, and lights the rows of the pages on screen, as the strip lights their tabs', () => {
    render(<NavigatorPanel />);
    expect(screen.getByRole('heading', { name: 'Pages' })).toBeTruthy();
    expect(screen.getByLabelText('Pages')).toBeTruthy();
    // Relaxed Write: the text alone.
    expect(litRows()).toEqual(['Overview']);
    act(() => useSessionStore.getState().setRelaxedFocus('split'));
    expect(litRows()).toEqual(['Overview', 'One']);
  });

  it('opens a page in the view it needs', () => {
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    expect(usePageStore.getState().activePageId).toBe(c1);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
  });

  it('"+ Page" asks which kind', () => {
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent?.trim())).toEqual(['Writing page', 'Diagram']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Writing page' }));
    expect(useRichTextPagesStore.getState().pageOrder).toHaveLength(3);
  });

  it('Show as tabs turns the sidebar off for the layout, and closes one over the page', () => {
    useUIPreferencesStore.getState().setPanelVisibleFor('relaxed', 'navigator', true);
    useSessionStore.setState({ pagesOverlayOpen: true });
    render(<NavigatorPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Show as tabs' }));
    expect(useUIPreferencesStore.getState().layout.modeOverrides.relaxed.navigator?.visible).toBe(false);
    expect(useSessionStore.getState().pagesOverlayOpen).toBe(false);
  });

  it("F2 on a row renames that row's page, and doesn't reach the window", async () => {
    const { ConfirmDialogHost } = await import('./confirm/ConfirmDialog');
    render(
      <>
        <NavigatorPanel />
        <ConfirmDialogHost />
      </>,
    );
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Two' }), { key: 'F2' });
    window.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
    expect(await screen.findByRole('textbox', { name: 'Page name' })).toHaveProperty('value', 'Two');
  });

  it('offers no "+ Page" on a view-only document', async () => {
    const registry = await import('../store/documentRegistry');
    const spy = vi.spyOn(registry, 'useActiveDocReadOnly').mockReturnValue(true);
    render(<NavigatorPanel />);
    expect(screen.queryByRole('button', { name: 'Add a page' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show as tabs' })).toBeTruthy();
    spy.mockRestore();
  });
});

// DSK-301: pinned in Designer or Technician, the sidebar docks; its header
// then offers Unpin, which a touch screen can reach (the right-click menu can't).
describe('pinned in a fly-out layout', () => {
  it('offers Unpin in its header, which puts it back', () => {
    act(() => {
      useUIPreferencesStore.getState().setDefaultLayout('technician');
      useUIPreferencesStore.getState().togglePinFor('technician', 'navigator');
    });
    // Laid over the page (a narrow window), unpinning would change nothing you can see.
    const over = render(<NavigatorPanel />);
    expect(screen.queryByRole('button', { name: 'Unpin Pages' })).toBeNull();
    over.unmount();
    render(<NavigatorPanel docked />);
    const button = screen.getByRole('button', { name: 'Unpin Pages' });
    expect(button.closest('.navigator-panel-head')).not.toBeNull();
    fireEvent.click(button);
    expect(useUIPreferencesStore.getState().layout.modeOverrides.technician.navigator?.pinned).toBe(false);
  });
});
