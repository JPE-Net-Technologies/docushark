/**
 * A diagram duplicated while its shared document is offline survives the
 * reconnect (DSK-284). The copy is marked pending-sync, as a new page is, so
 * the reconnect's page-list adoption doesn't take its absence from the relay's
 * list for a delete.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ offline: false }));
vi.mock('../../collaboration/sharedDocOffline', () => ({ sharedDocOffline: () => h.offline }));

import { duplicateDiagramPage } from './duplicateDiagramPage';
import { usePageStore } from '../../store/pageStore';
import { isPagePendingSync, usePendingSyncPages } from '../../store/pendingSyncPages';
import { usePersistenceStore } from '../../store/persistenceStore';

let original = '';

beforeEach(() => {
  localStorage.clear();
  h.offline = false;
  usePendingSyncPages.getState().clearDoc('doc-1');
  usePersistenceStore.setState({ currentDocumentId: 'doc-1' });
  usePageStore.getState().reset();
  usePageStore.getState().initializeDefault();
  original = usePageStore.getState().pageOrder[0]!;
});

/** The relay's page list as a reconnect delivers it: only the pages it has. */
function relayListWithout(copyId: string) {
  const { pages, pageOrder } = usePageStore.getState();
  const order = pageOrder.filter((id) => id !== copyId);
  return {
    pageOrder: order,
    pages: Object.fromEntries(order.map((id) => [id, { id, name: pages[id]!.name, createdAt: pages[id]!.createdAt, modifiedAt: pages[id]!.modifiedAt }])),
  };
}

describe('duplicateDiagramPage', () => {
  it('marks a copy made offline, and the reconnect keeps it', () => {
    h.offline = true;
    const copy = duplicateDiagramPage(original)!;
    expect(isPagePendingSync(copy)).toBe(true);
    expect(isPagePendingSync(original)).toBe(false);

    usePageStore.getState().applyRemoteCanvasPageList(relayListWithout(copy) as never);
    expect(usePageStore.getState().pages[copy]).toBeDefined();
  });

  it('leaves a copy made online unmarked: the relay takes it as it takes any page', () => {
    const copy = duplicateDiagramPage(original)!;
    expect(copy).toBeTruthy();
    expect(isPagePendingSync(copy)).toBe(false);
  });

  it('returns null and marks nothing for a page that does not exist', () => {
    h.offline = true;
    expect(duplicateDiagramPage('missing')).toBeNull();
  });
});

describe('one way to duplicate a diagram', () => {
  it('no other UI code calls the store\'s duplicatePage, so no menu skips the marking', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join, resolve } = await import('node:path');
    const root = resolve(process.cwd(), 'src/ui');
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (/\.duplicatePage\b|state\.duplicatePage|s\.duplicatePage/.test(readFileSync(path, 'utf8'))) callers.push(path.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(callers).toEqual(['pages/duplicateDiagramPage.ts']);
  });
});
