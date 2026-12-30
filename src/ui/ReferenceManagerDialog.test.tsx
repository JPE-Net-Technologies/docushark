/**
 * Tests for ReferenceManagerDialog (JP-89 slice 5).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ReferenceManagerDialog } from './ReferenceManagerDialog';
import { useReferenceStore } from '../store/referenceStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { setMovingToTrash } from '../store/movingToTrash';
import { closeDocument, OPEN_DOC_ID, openEditableDocument } from '../test/openDocument';

beforeEach(() => useReferenceStore.getState().clear());
afterEach(() => {
  vi.unstubAllGlobals();
});

const noop = () => {};

describe('ReferenceManagerDialog', () => {
  it('imports pasted CSL-JSON into the library and lists it', async () => {
    render(<ReferenceManagerDialog onClose={noop} />);

    fireEvent.change(screen.getByLabelText('Import BibTeX or CSL-JSON'), {
      target: { value: '[{"id":"smith2020","type":"article-journal","title":"On Things","author":[{"family":"Smith"}]}]' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(useReferenceStore.getState().itemOrder).toContain('smith2020'));
    expect(screen.getByText(/Smith/)).toBeTruthy();
  });

  it('removes a reference', async () => {
    useReferenceStore.getState().addReference({ id: 'doe2019', type: 'book', title: 'A Book', author: [{ family: 'Doe' }] });
    render(<ReferenceManagerDialog onClose={noop} />);

    expect(screen.getByText(/Doe/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove doe2019' }));

    await waitFor(() => expect(useReferenceStore.getState().itemOrder).not.toContain('doe2019'));
  });

  it('changes the active citation style', () => {
    render(<ReferenceManagerDialog onClose={noop} />);
    // The app's own select (DSK-93): open its list, then choose.
    fireEvent.keyDown(screen.getByRole('button', { name: /^Citation style:/ }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^MLA/ }));
    expect(useReferenceStore.getState().activeStyle).toBe('mla');
  });

  it('resolves a DOI via the network and imports it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ DOI: '10.1000/xyz', type: 'article-journal', title: 'Resolved', author: [{ family: 'Net' }] }),
      })),
    );
    render(<ReferenceManagerDialog onClose={noop} />);

    fireEvent.change(screen.getByLabelText('Add by DOI'), { target: { value: '10.1000/xyz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));

    await waitFor(() => expect(useReferenceStore.getState().itemOrder).toContain('10.1000/xyz'));
    expect(screen.getByText(/Resolved/)).toBeTruthy();
  });

  it.each([
    ['looked up', 'Add by DOI', '10.1000/xyz', 'Look up'],
    ['pasted', 'Import BibTeX or CSL-JSON', '[{"id":"smith2020","type":"article-journal","title":"On Things"}]', 'Import'],
  ])('what’s %s isn’t added to another document that’s open by then', async (_, field, value, button) => {
    let found: (value: unknown) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => (found = resolve))));
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    usePersistenceStore.getState().newDocument('Plan');
    render(<ReferenceManagerDialog onClose={noop} />);
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    act(() => usePersistenceStore.getState().newDocument('Another'));
    found({ ok: true, status: 200, json: async () => ({ DOI: '10.1000/xyz', type: 'article-journal', title: 'Resolved' }) });
    await waitFor(() => expect(info.mock.calls).toEqual([['The references weren’t added: you had gone on to another page or document by then.']]));
    expect(useReferenceStore.getState().itemOrder).toEqual([]);
  });

  it('surfaces an error toast for an invalid DOI (no network call)', async () => {
    const errorSpy = vi.spyOn(useNotificationStore.getState(), 'error');
    render(<ReferenceManagerDialog onClose={noop} />);

    fireEvent.change(screen.getByLabelText('Add by DOI'), { target: { value: 'not-a-doi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));

    await waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(useReferenceStore.getState().itemOrder).toHaveLength(0);
  });

  // The manager closes on a read-only document, but a lookup it started can end
  // after the switch: it adds nothing, and says why rather than "Added 0".
  it('a DOI lookup that ends after the document turned read-only adds nothing, and says why', async () => {
    openEditableDocument();
    try {
      useNotificationStore.setState({ notifications: [] });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          setMovingToTrash(OPEN_DOC_ID, true);
          return {
            ok: true,
            status: 200,
            json: async () => ({ DOI: '10.1000/xyz', type: 'article-journal', title: 'Resolved' }),
          };
        }),
      );
      render(<ReferenceManagerDialog onClose={noop} />);

      fireEvent.change(screen.getByLabelText('Add by DOI'), { target: { value: '10.1000/xyz' } });
      fireEvent.click(screen.getByRole('button', { name: 'Look up' }));

      const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);
      await waitFor(() => expect(messages()).toEqual(['This document is moving to Trash, so nothing can be added to it.']));
      expect(useReferenceStore.getState().itemOrder).toHaveLength(0);
    } finally {
      closeDocument();
    }
  });
});
