import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, createDocument, getDocumentMetadata } from '../../types/Document';
import { moveToTrash } from '../../storage/TrashStorage';
import { useNotificationStore } from '../../store/notificationStore';
import { TrashView } from './TrashView';

beforeEach(() => {
  localStorage.clear();
  const doc = createDocument('Plan', 'plan', 'p1');
  moveToTrash(doc, getDocumentMetadata(doc));
});
afterEach(() => vi.restoreAllMocks());

it('says why a document could not be restored, and keeps it in the list', async () => {
  const said = vi.spyOn(useNotificationStore.getState(), 'error');
  const store = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === STORAGE_KEYS.DOCUMENT_INDEX) throw new DOMException('full', 'QuotaExceededError');
    store.call(this, key, value);
  });
  render(<TrashView onBack={() => {}} />);

  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

  await waitFor(() => expect(said).toHaveBeenCalledWith(expect.stringContaining('no room on this device to restore “Plan”')));
  expect(screen.queryByText('Plan')).not.toBeNull();
});
