/**
 * Groups in the page strip's writing tabs (DSK-262, DSK-263): a page and the
 * subpages that follow it show as a chip and their tabs; the chip folds; the
 * menu adds, moves and deletes subpages; a drop on a group's tab joins it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../store/integrationHubStore', () => {
  const state = { hub: null, ensureLoaded: async () => {} };
  return {
    useIntegrationHubStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
    }),
    providerLabel: (_hub: unknown, id: string) => (id === 'notion' ? 'Notion' : id),
    workspaceIntegrationState: () => null,
  };
});

import { PageStrip } from './PageStrip';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { usePageStore } from '../../store/pageStore';
import { useDocumentStore } from '../../store/documentStore';
import { useNotificationStore } from '../../store/notificationStore';
import { usePendingPageDeletes } from '../../store/pendingPageDeleteStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

const prose = () => useRichTextPagesStore.getState();
/** The writing tabs: the strip's tabs before the diagrams. */
const writingTabs = () => screen.getAllByRole('tab').filter((t) => t.dataset['tabKey']?.startsWith('prose:'));
const tabNames = () => writingTabs().map((t) => t.querySelector('.page-tab-name')?.textContent);
const chip = (name: RegExp) => screen.getByRole('button', { name });
const openMenuOf = (label: string) => fireEvent.click(screen.getByLabelText(`${label}: page menu`));
const lastToast = () => {
  const { notifications } = useNotificationStore.getState();
  return notifications[notifications.length - 1]!;
};

// jsdom has no DragEvent, so a drop's pointer position would be lost: give it one.
let installedDragEvent = false;
beforeAll(() => {
  if (typeof globalThis.DragEvent === 'undefined') {
    installedDragEvent = true;
    class TestDragEvent extends MouseEvent {
      dataTransfer: DataTransfer | null;
      constructor(type: string, init: DragEventInit = {}) {
        super(type, init);
        this.dataTransfer = init.dataTransfer ?? null;
      }
    }
    globalThis.DragEvent = TestDragEvent as unknown as typeof DragEvent;
  }
});

afterAll(() => {
  if (installedDragEvent) delete (globalThis as { DragEvent?: unknown }).DragEvent;
});

beforeEach(() => {
  useNotificationStore.getState().dismissAll();
  usePendingPageDeletes.setState({ pending: {} });
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
  useSessionStore.setState({ relaxedFocus: 'write', lastSurface: null, editorFullscreen: false, pagesOverlayOpen: false });
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  usePageStore.getState().createPage();
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  // Overview; Protocol with two subpages; Notes.
  prose().createPage('Overview', undefined, 'p1');
  prose().createPage('Protocol', '#22c55e', 'p2');
  prose().createPage('Messages', undefined, 's1', { parentId: 'p2' });
  prose().createPage('Conflicts', undefined, 's2', { parentId: 'p2' });
  prose().createPage('Notes', undefined, 'p3');
  prose().setActivePage('p1');
});

afterEach(cleanup);

describe('groups in the page strip', () => {
  it('show a page and its subpages as a chip, then their tabs with the group line', () => {
    render(<PageStrip />);
    const groupChip = chip(/Protocol: group of 3 pages/);
    expect(groupChip.textContent).toContain('Protocol');
    expect(groupChip.textContent).toContain('3');
    expect(groupChip.getAttribute('aria-expanded')).toBe('true');
    // The chip takes the page's colour, with text that reads on it.
    expect(groupChip.style.background).toBe('rgb(34, 197, 94)');
    expect(tabNames()).toEqual(['Overview', 'Protocol', 'Messages', 'Conflicts', 'Notes']);
    const inGroup = writingTabs().filter((t) => t.classList.contains('in-group'));
    expect(inGroup.map((t) => t.getAttribute('data-page-id'))).toEqual(['p2', 's1', 's2']);
  });

  it('fold from the chip, keeping the open page in view', () => {
    prose().setActivePage('s2');
    render(<PageStrip />);
    fireEvent.click(chip(/Protocol: group of 3 pages/));
    expect(chip(/Protocol: group of 3 pages, folded/).getAttribute('aria-expanded')).toBe('false');
    expect(tabNames()).toEqual(['Overview', 'Conflicts', 'Notes']);

    fireEvent.click(chip(/Protocol: group of 3 pages, folded/));
    expect(tabNames()).toEqual(['Overview', 'Protocol', 'Messages', 'Conflicts', 'Notes']);
  });

  it('a Notion family shows as a group too', () => {
    const notion = (externalId: string, parentExternalId?: string) => ({
      provider: 'notion',
      externalId,
      syncedAt: 1,
      ...(parentExternalId ? { parentExternalId } : {}),
    });
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    prose().createPage('Handbook', undefined, 'n1');
    prose().createPage('Onboarding', undefined, 'n2');
    prose().setPageMirror('n1', notion('hb'));
    prose().setPageMirror('n2', notion('ob', 'hb'));
    render(<PageStrip />);
    expect(chip(/Handbook: group of 2 pages/)).toBeTruthy();
    expect(tabNames()).toEqual(['Handbook', 'Onboarding']);
  });

  it("add a subpage from a page's menu, at the end of its group, and open it", () => {
    render(<PageStrip />);
    openMenuOf('Protocol');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add a subpage' }));
    const added = prose().activePageId!;
    expect(prose().pages[added]?.parentId).toBe('p2');
    expect(prose().pageOrder).toEqual(['p1', 'p2', 's1', 's2', added, 'p3']);
    expect(chip(/Protocol: group of 4 pages/)).toBeTruthy();
  });

  it('delete a page with its subpages, saying how many, and bring them all back with Undo', () => {
    render(<PageStrip />);
    openMenuOf('Protocol');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete page and its 2 subpages' }));
    expect(tabNames()).toEqual(['Overview', 'Notes']);
    expect(lastToast().message).toBe('“Protocol” and 2 subpages deleted');

    // Undo restores the whole group.
    act(() => lastToast().onAction!());
    expect(tabNames()).toEqual(['Overview', 'Protocol', 'Messages', 'Conflicts', 'Notes']);
  });

  it('move a subpage out of its group, to just after it', () => {
    render(<PageStrip />);
    openMenuOf('Messages');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move out of “Protocol”' }));
    expect(prose().pages['s1']?.parentId).toBeUndefined();
    expect(prose().pageOrder).toEqual(['p1', 'p2', 's2', 's1', 'p3']);
    expect(chip(/Protocol: group of 2 pages/)).toBeTruthy();
  });

  it('a tab dropped on the left half of a subpage joins its group', () => {
    render(<PageStrip />);
    const notes = screen.getByRole('tab', { name: 'Notes' });
    const conflicts = screen.getByRole('tab', { name: 'Conflicts' });
    vi.spyOn(conflicts, 'getBoundingClientRect').mockReturnValue({ left: 100, width: 80, top: 0, height: 30, right: 180, bottom: 30, x: 100, y: 0, toJSON: () => ({}) });
    const dataTransfer = { setData: () => {}, effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(notes, { dataTransfer });
    fireEvent.dragOver(conflicts, { dataTransfer, clientX: 110 });
    fireEvent.drop(conflicts, { dataTransfer, clientX: 110 });
    expect(prose().pageOrder).toEqual(['p1', 'p2', 's1', 'p3', 's2']);
    expect(prose().pages['p3']?.parentId).toBe('p2');
  });

  it('a page dropped on the empty end of the row goes last, at top level', () => {
    // Make Notes a subpage first, so the row ends with the group.
    prose().setPageParent('p3', 'p2');
    render(<PageStrip />);
    const overview = screen.getByRole('tab', { name: 'Overview' });
    const end = document.querySelector('.page-tab-end-drop')!;
    const dataTransfer = { setData: () => {}, effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(overview, { dataTransfer });
    fireEvent.dragOver(end, { dataTransfer });
    fireEvent.drop(end, { dataTransfer });
    expect(prose().pageOrder).toEqual(['p2', 's1', 's2', 'p3', 'p1']);
    expect(prose().pages['p1']?.parentId).toBeUndefined();
  });

  it('arrow keys reach the chip, and Enter on it folds the group', () => {
    render(<PageStrip />);
    const overview = screen.getByRole('tab', { name: 'Overview' });
    overview.focus();
    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    const groupChip = chip(/Protocol: group of 3 pages/);
    expect(document.activeElement).toBe(groupChip);
    fireEvent.keyDown(groupChip, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Protocol' }));
  });
});
