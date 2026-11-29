/**
 * The Navigator as a phone's Pages sheet (DSK-261): find a page, add one of
 * either kind, Move to… without dragging, the tabs' menu, and nothing to
 * change in a view-only document.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const access = vi.hoisted(() => ({ readOnly: false }));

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

vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  useActiveDocReadOnly: () => access.readOnly,
}));

import { NavigatorPanel } from './NavigatorPanel';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePageStore } from '../store/pageStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePendingPageDeletes } from '../store/pendingPageDeleteStore';

let two = '';

beforeEach(() => {
  access.readOnly = false;
  useNotificationStore.getState().dismissAll();
  usePendingPageDeletes.setState({ pending: {} });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().setRelaxedFocus('write');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  const prose = useRichTextPagesStore.getState();
  prose.createPage('Prose', undefined, 'p1');
  prose.createPage('Prose p.2', undefined, 'p2');
  prose.updatePageContent('p1', '<h1>Overview</h1>');
  prose.setActivePage('p1');
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  usePageStore.getState().createPage('One');
  two = usePageStore.getState().createPage('Two');
});

afterEach(cleanup);

const menuItems = () => screen.getAllByRole('menuitem').map((i) => i.textContent?.trim());

describe('the Pages sheet', () => {
  it('finds a page by name, and choosing it opens it in its view and closes the sheet', () => {
    const onPick = vi.fn();
    render(<NavigatorPanel variant="sheet" onPick={onPick} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a page' }), { target: { value: 'tw' } });
    expect(screen.queryByRole('button', { name: 'Overview' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Two, diagram' }));
    expect(usePageStore.getState().activePageId).toBe(two);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('asks which kind "+ Page" adds, then opens the new page', () => {
    const onPick = vi.fn();
    render(<NavigatorPanel variant="sheet" onPick={onPick} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Diagram' }));
    const canvas = usePageStore.getState();
    expect(canvas.pageOrder).toHaveLength(3);
    expect(canvas.activePageId).toBe(canvas.pageOrder[2]);
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('moves a page without dragging', () => {
    render(<NavigatorPanel variant="sheet" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Page 2' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Move to/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'The start' }));
    expect(useRichTextPagesStore.getState().pageOrder).toEqual(['p2', 'p1']);
  });

  it("gives a writing page the tabs' menu, Color included", () => {
    render(<NavigatorPanel variant="sheet" />);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Page 2' }));
    expect(menuItems()).toEqual([
      'Open',
      'Rename…',
      expect.stringContaining('Color'),
      'Add a subpage',
      'Duplicate',
      'Move to…',
      'Subpage of…',
      'Delete page',
    ]);
    expect(screen.queryByRole('button', { name: 'Hide Navigator panel' })).toBeNull();
  });

  it('offers nothing to change in a view-only document', () => {
    access.readOnly = true;
    render(<NavigatorPanel variant="sheet" />);
    expect(screen.queryByRole('button', { name: 'Add a page' })).toBeNull();
    expect(document.querySelectorAll('.navigator-drag-handle[role="button"]')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Two' }));
    expect(menuItems()).toEqual(['Open']);
  });

  it("shows a page's color in its row once it's chosen, as its tab does", () => {
    render(<NavigatorPanel variant="sheet" />);
    const row = () => screen.getByRole('button', { name: 'Page 2' });
    expect(row().querySelector('.navigator-row-color')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Page 2' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Color/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Red' }));
    expect(useRichTextPagesStore.getState().pages['p2']?.color).toBe('#ef4444');
    const dot = row().querySelector('.navigator-row-color') as HTMLElement | null;
    expect(dot?.style.background).toBe('rgb(239, 68, 68)');
  });
});

