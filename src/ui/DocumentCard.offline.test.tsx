/**
 * Making a workspace document available offline from the card's menu
 * (JP-281). The meta row's cloud icon is the only other way in, and it explains
 * itself only in a tooltip, which a touch screen never shows; on a phone it was
 * also a 14px target. The menu entry has a label, on every device, and reports
 * progress while the copy is saved.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { DocumentCard, offlineMenuLabel } from './DocumentCard';
import type { LocalDocument, RemoteDocument } from '../types/DocumentRegistry';
import type { OfflineStatus } from '../store/offlineAvailability';

vi.mock('./confirm/confirmStore', () => ({ confirmDialog: vi.fn() }));

const remote: RemoteDocument = {
  type: 'remote',
  id: 'r1',
  name: 'Site survey',
  pageCount: 1,
  createdAt: 0,
  modifiedAt: 0,
  relayId: 'relay-a:9876',
  workspaceId: 'ws-1',
  ownerId: 'u1',
  ownerName: 'User',
  permission: 'owner',
  syncState: 'synced',
  lastSyncedAt: 0,
};

const local: LocalDocument = {
  type: 'local',
  id: 'l1',
  name: 'Field notes',
  pageCount: 1,
  createdAt: 0,
  modifiedAt: 0,
};

const onlineOnly: OfflineStatus = { state: 'online-only', present: 0, total: 0, bodyCached: false };
const partial: OfflineStatus = { state: 'partial', present: 3, total: 5, bodyCached: true };
const ready: OfflineStatus = { state: 'ready', present: 5, total: 5, bodyCached: true };

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
}

describe('offlineMenuLabel', () => {
  it('says what choosing it does', () => {
    expect(offlineMenuLabel(onlineOnly, null)).toBe('Make available offline');
    expect(offlineMenuLabel(undefined, undefined)).toBe('Make available offline');
  });

  it('offers to finish a copy that is missing files', () => {
    expect(offlineMenuLabel(partial, null)).toBe('Finish saving offline (3/5 files)');
  });

  it('reports progress while the copy is saved', () => {
    expect(offlineMenuLabel(onlineOnly, { done: 2, total: 5 })).toBe('Saving offline… 2/5');
    expect(offlineMenuLabel(partial, { done: 0, total: 0 })).toBe('Saving offline…');
  });
});

describe('Make available offline in the card menu', () => {
  beforeEach(() => cleanup());

  it.each([
    ['on touch', true],
    ['with a mouse', false],
  ])('is offered %s, and starts the copy', (_label, touch) => {
    const onMakeAvailableOffline = vi.fn();
    render(
      <DocumentCard
        record={remote}
        touch={touch}
        offlineStatus={onlineOnly}
        onMakeAvailableOffline={onMakeAvailableOffline}
        onDelete={vi.fn()}
      />,
    );
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Make available offline' }));
    expect(onMakeAvailableOffline).toHaveBeenCalledWith('r1');
  });

  it('offers to finish a partial copy', () => {
    const onMakeAvailableOffline = vi.fn();
    render(
      <DocumentCard
        record={remote}
        touch
        offlineStatus={partial}
        onMakeAvailableOffline={onMakeAvailableOffline}
        onDelete={vi.fn()}
      />,
    );
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Finish saving offline (3/5 files)' }));
    expect(onMakeAvailableOffline).toHaveBeenCalledWith('r1');
  });

  it('shows progress while saving, and does not start a second copy', () => {
    const onMakeAvailableOffline = vi.fn();
    render(
      <DocumentCard
        record={remote}
        touch
        offlineStatus={onlineOnly}
        offlineProgress={{ done: 2, total: 5 }}
        onMakeAvailableOffline={onMakeAvailableOffline}
        onDelete={vi.fn()}
      />,
    );
    openMenu();
    const item = screen.getByRole('menuitem', { name: 'Saving offline… 2/5' }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    expect(onMakeAvailableOffline).not.toHaveBeenCalled();
  });

  it('is not offered once the copy is complete', () => {
    render(
      <DocumentCard
        record={remote}
        touch
        offlineStatus={ready}
        onMakeAvailableOffline={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    openMenu();
    expect(screen.queryByRole('menuitem', { name: /offline/i })).toBeNull();
  });

  it('is not offered for a local document, which is always here', () => {
    render(<DocumentCard record={local} touch onMakeAvailableOffline={vi.fn()} onDelete={vi.fn()} />);
    openMenu();
    expect(screen.queryByRole('menuitem', { name: /offline/i })).toBeNull();
  });

  it('is not offered when the list gives no way to make one', () => {
    render(<DocumentCard record={remote} touch offlineStatus={onlineOnly} onDelete={vi.fn()} />);
    openMenu();
    expect(screen.queryByRole('menuitem', { name: /offline/i })).toBeNull();
  });

  it('keeps the meta row control beside it', () => {
    const onMakeAvailableOffline = vi.fn();
    render(
      <DocumentCard
        record={remote}
        touch
        offlineStatus={onlineOnly}
        onMakeAvailableOffline={onMakeAvailableOffline}
        onDelete={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Make available offline' }));
    expect(onMakeAvailableOffline).toHaveBeenCalledWith('r1');
  });
});
