/**
 * The page bar (DSK-261): the open page and where it sits, arrows through
 * every page (writing, then diagrams), and the name opening Pages.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../store/integrationHubStore', () => {
  const state = { hub: null, ensureLoaded: async () => {} };
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => id,
    workspaceIntegrationState: () => null,
  };
});

import { MobilePageBar } from './MobilePageBar';
import { usePageStore } from '../../store/pageStore';
import { useDocumentStore } from '../../store/documentStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { usePendingPageDeletes } from '../../store/pendingPageDeleteStore';

let diagram = '';

beforeEach(() => {
  usePendingPageDeletes.setState({ pending: {} });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.getState().setRelaxedFocus('write');
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  const prose = useRichTextPagesStore.getState();
  prose.createPage('Prose', undefined, 'w1');
  prose.createPage('Prose p.2', undefined, 'w2');
  prose.updatePageContent('w1', '<h1>Overview</h1>');
  prose.setActivePage('w1');
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  diagram = usePageStore.getState().createPage('Canvas');
  usePageStore.getState().setActivePage(diagram);
});

afterEach(cleanup);

const pageButton = () => screen.getByRole('button', { name: /Show all pages/ });

describe('the page bar', () => {
  it('shows the open page and where it sits, and steps through every page', () => {
    render(<MobilePageBar />);
    expect(pageButton().textContent).toContain('Overview');
    expect(pageButton().textContent).toContain('1 of 3');
    expect((screen.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Next page: Page 2' }));
    expect(useRichTextPagesStore.getState().activePageId).toBe('w2');
    expect(pageButton().textContent).toContain('2 of 3');

    // From the last writing page to the first diagram: the canvas opens.
    fireEvent.click(screen.getByRole('button', { name: 'Next page: Diagram 1' }));
    expect(useSessionStore.getState().relaxedFocus).toBe('diagram');
    expect(pageButton().textContent).toContain('Diagram 1');
    expect(pageButton().textContent).toContain('3 of 3');
    expect((screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Previous page: Page 2' }));
    expect(useSessionStore.getState().relaxedFocus).toBe('write');
  });

  it('opens Pages from the page name', () => {
    render(<MobilePageBar />);
    fireEvent.click(pageButton());
    expect(screen.getByRole('dialog', { name: 'Pages' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Find a page' })).toBeTruthy();
  });

  it('says which page a subpage belongs to', () => {
    useRichTextPagesStore.setState((s) => ({
      pages: {
        ...s.pages,
        w1: { ...s.pages['w1']!, mirror: { provider: 'notion', externalId: 'A', syncedAt: 1 } },
        w2: { ...s.pages['w2']!, mirror: { provider: 'notion', externalId: 'B', parentExternalId: 'A', syncedAt: 1 } },
      },
      activePageId: 'w2',
    }));
    render(<MobilePageBar />);
    expect(pageButton().textContent).toContain('Overview ›');
  });

  it('opens Pages under dialogs and toasts, so Rename and Undo show over it', () => {
    render(<MobilePageBar />);
    fireEvent.click(pageButton());
    const layer = screen.getByRole('dialog', { name: 'Pages' }).closest('.mobile-sheet-layer');
    expect(layer?.classList.contains('mobile-sheet-layer--surface')).toBe(true);
  });

  it('looks like a button that opens something', () => {
    render(<MobilePageBar />);
    expect(pageButton().querySelector('.mobile-page-bar-chevron')).not.toBeNull();
  });

  it("shows a writing page's color in place of its icon, as its tab does", () => {
    render(<MobilePageBar />);
    expect(pageButton().querySelector('.mobile-page-bar-color')).toBeNull();
    act(() => useRichTextPagesStore.getState().setPageColor('w1', '#ef4444'));
    const dot = pageButton().querySelector('.mobile-page-bar-color') as HTMLElement | null;
    expect(dot?.style.background).toBe('rgb(239, 68, 68)');
    expect(pageButton().querySelector('.page-tab-kind-icon')).toBeNull();
  });
});
