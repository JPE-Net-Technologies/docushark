/**
 * The fail-closed read-only guard (JP-464).
 *
 * Every read-only enforcement point in the app (Engine, CommandRegistry, both
 * prose editors, the toolbars) resolves through `isActiveDocReadOnly` /
 * `useActiveDocReadOnly`. These tests pin the guard's shape:
 *
 * - an ACTIVE id with no registry record is READ-ONLY (the guest invariant —
 *   before JP-464 this arm failed open, and a guest document would have
 *   rendered fully editable);
 * - `external` records are read-only by allowlist omission, not by naming;
 * - the null-active state stays editable (a fresh scratch document is only
 *   registered on first save — flipping this arm breaks new-document flow).
 *
 * Mutation check (verification step): revert either arm and the named test
 * here fails.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeDocReadOnlyReason,
  isActiveDocReadOnly,
  cannotAddNotice,
  readOnlyExplanation,
  readOnlyLabel,
  readOnlyNotice,
  useActiveDocReadOnlyReason,
  useDocumentRegistry,
} from './documentRegistry';
import { act, renderHook } from '@testing-library/react';
import { useConnectionStore } from './connectionStore';
import { setMovingToTrash } from './movingToTrash';
import { clearNotLive, setNotLive } from './notLive';
import type { ExternalDocument } from '../types/DocumentRegistry';
import {
  closeDocument,
  OPEN_DOC_ID,
  openEditableDocument,
  openReadOnlyDocument,
  READ_ONLY_REASONS,
  workspaceRecord,
} from '../test/openDocument';
import { useTransferStore } from './transferStore';

function externalRecord(id: string): ExternalDocument {
  return {
    type: 'external',
    source: 'share-link',
    id,
    name: 'Guest Doc',
    pageCount: 1,
    createdAt: 1,
    modifiedAt: 1,
  };
}

beforeEach(() => {
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
});

describe('isActiveDocReadOnly (fail-closed, JP-464)', () => {
  it('no active document → editable (the unsaved scratch doc)', () => {
    expect(isActiveDocReadOnly()).toBe(false);
  });

  it('an active id WITHOUT a registry record → read-only (the guest invariant)', () => {
    useDocumentRegistry.setState({ activeDocumentId: 'ghost-doc' });
    expect(isActiveDocReadOnly()).toBe(true);
  });

  it('an external (share-link) record → read-only', () => {
    useDocumentRegistry.getState().registerExternal(externalRecord('guest-1'));
    useDocumentRegistry.getState().setActiveDocument('guest-1');
    expect(isActiveDocReadOnly()).toBe(true);
  });

  it('regression: local docs and remote editors stay editable; remote viewers do not', () => {
    const base = { id: 'd', name: 'D', pageCount: 1, createdAt: 1, modifiedAt: 1 };
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ ...base, type: 'local' }, false],
      [
        {
          ...base,
          type: 'remote',
          relayId: 'r',
          workspaceId: 'w',
          ownerId: 'o',
          ownerName: 'O',
          permission: 'editor',
          syncState: 'synced',
          lastSyncedAt: 1,
        },
        false,
      ],
      [
        {
          ...base,
          type: 'remote',
          relayId: 'r',
          workspaceId: 'w',
          ownerId: 'o',
          ownerName: 'O',
          permission: 'viewer',
          syncState: 'synced',
          lastSyncedAt: 1,
        },
        true,
      ],
      [
        {
          ...base,
          type: 'remote',
          relayId: 'r',
          workspaceId: 'w',
          ownerId: 'o',
          ownerName: 'O',
          permission: 'none',
          syncState: 'synced',
          lastSyncedAt: 1,
        },
        true,
      ],
    ];
    for (const [record, expected] of cases) {
      useDocumentRegistry.setState({
        entries: {
          d: { record: record as never, isLoading: false },
        },
        activeDocumentId: 'd',
      });
      expect(isActiveDocReadOnly(), `${String(record['type'])}/${String(record['permission'])}`).toBe(expected);
    }
  });

  it('a read-only doc hides the add-page control (found live on a guest view)', async () => {
    // Adding a page is a write. The control had no guard, so a workspace
    // viewer — and a share-link reader — could add pages the relay refuses.
    // Gated centrally in PageTabStrip via this predicate.
    const { render, screen } = await import('@testing-library/react');
    const { PageTabStrip } = await import('../ui/components/PageTabStrip');
    const items = [{ id: 'p1', label: 'Page 1' }];
    const renderTab = (item: { id: string; label: string }) => (
      <button key={item.id} data-tab-key={item.id}>
        {item.label}
      </button>
    );

    useDocumentRegistry.getState().registerExternal(externalRecord('guest-tabs'));
    useDocumentRegistry.getState().setActiveDocument('guest-tabs');
    const readOnly = render(
      <PageTabStrip
        items={items}
        activeId="p1"
        onSelect={() => {}}
        onAdd={() => {}}
        renderTab={renderTab}
      />,
    );
    expect(screen.queryByLabelText('Add page')).toBeNull();
    readOnly.unmount();

    // Same strip, an editable document → the control is back.
    useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
    render(
      <PageTabStrip
        items={items}
        activeId="p1"
        onSelect={() => {}}
        onAdd={() => {}}
        renderTab={renderTab}
      />,
    );
    expect(screen.queryByLabelText('Add page')).not.toBeNull();
  });

  it('external records never reach the persisted snapshot', () => {
    // Caught live: the registry's persist middleware serialized the guest
    // record wholesale, leaving a "Shared with you" ghost in the visitor's
    // localStorage across sessions. Session-only means session-only.
    useDocumentRegistry.getState().registerExternal(externalRecord('guest-persist'));
    const partialize = useDocumentRegistry.persist.getOptions().partialize!;
    const snapshot = partialize(useDocumentRegistry.getState()) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(snapshot.entries)).not.toContain('guest-persist');
  });

  it('external records never surface in browser listings', () => {
    useDocumentRegistry.getState().registerExternal(externalRecord('guest-2'));
    const listed = useDocumentRegistry
      .getState()
      .getFilteredDocuments()
      .map((r) => r.id);
    expect(listed).not.toContain('guest-2');
  });
});

describe('the read-only gate says why (activeDocReadOnlyReason)', () => {
  // The one place every edit path asks. The reason lets a surface say why
  // nothing changed, and is what a new cause of read-only joins.
  afterEach(() => closeDocument());

  it('an editable document, or none open: no reason', () => {
    expect(activeDocReadOnlyReason()).toBeNull();
    openEditableDocument();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(isActiveDocReadOnly()).toBe(false);
  });

  it('a viewer, no grant, a guest record or an unregistered id: view only', () => {
    openReadOnlyDocument('view-only');
    expect(activeDocReadOnlyReason()).toBe('view-only');
    useDocumentRegistry.setState({
      entries: { [OPEN_DOC_ID]: { record: workspaceRecord('none'), isLoading: false } },
    });
    expect(activeDocReadOnlyReason()).toBe('view-only');
    useDocumentRegistry.getState().registerExternal(externalRecord('guest-3'));
    useDocumentRegistry.getState().setActiveDocument('guest-3');
    expect(activeDocReadOnlyReason()).toBe('view-only');
    useDocumentRegistry.setState({ activeDocumentId: 'ghost-doc' });
    expect(activeDocReadOnlyReason()).toBe('view-only');
  });

  it('an editable document on its way to Trash: moving to Trash, and editable again after', () => {
    openReadOnlyDocument('moving-to-trash');
    expect(activeDocReadOnlyReason()).toBe('moving-to-trash');
    expect(isActiveDocReadOnly()).toBe(true);
    setMovingToTrash(OPEN_DOC_ID, false);
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it.each(READ_ONLY_REASONS.filter((why) => why !== 'moving-to-personal' && why !== 'moving-to-workspace'))(
    'on its way to Personal, or to the workspace: that, whatever else is true (%s), and the other again when the move stops',
    (why) => {
      openReadOnlyDocument(why);
      const { result } = renderHook(() => useActiveDocReadOnlyReason());
      const reasons = () => [activeDocReadOnlyReason(), result.current];
      for (const [to, moving] of [['to-personal', 'moving-to-personal'], ['to-relay', 'moving-to-workspace']] as const) {
        act(() => useTransferStore.getState().begin(OPEN_DOC_ID, to));
        expect(reasons()).toEqual([moving, moving]);
        act(() => useTransferStore.getState().fail('no'));
        expect(reasons()).toEqual([why, why]);
      }
    },
  );

  it('in the workspace, but not open from there yet: still moving', () => {
    openEditableDocument();
    const { begin, setPhase, reset } = useTransferStore.getState();
    begin(OPEN_DOC_ID, 'to-relay');
    setPhase('committed');
    expect(activeDocReadOnlyReason()).toBe('moving-to-workspace');
    reset();
    expect(activeDocReadOnlyReason()).toBeNull();
    begin(OPEN_DOC_ID, 'to-personal');
    setPhase('committed');
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it('the hook answers the same, and follows a change', () => {
    openEditableDocument();
    const { result } = renderHook(() => useActiveDocReadOnlyReason());
    expect(result.current).toBeNull();
    act(() => setMovingToTrash(OPEN_DOC_ID, true));
    expect(result.current).toBe('moving-to-trash');
    act(() => {
      setMovingToTrash(OPEN_DOC_ID, false);
      useDocumentRegistry.setState({
        entries: { [OPEN_DOC_ID]: { record: workspaceRecord('viewer'), isLoading: false } },
      });
    });
    expect(result.current).toBe('view-only');
  });

  it('a workspace document that can’t go live: why, and editable once it can', () => {
    openReadOnlyDocument('not-here-yet');
    const { result } = renderHook(() => useActiveDocReadOnlyReason());
    expect([activeDocReadOnlyReason(), result.current]).toEqual(['not-here-yet', 'not-here-yet']);
    act(() => setNotLive(OPEN_DOC_ID, 'content-lost')); // the workspace has said why
    expect([activeDocReadOnlyReason(), result.current]).toEqual(['content-lost', 'content-lost']);
    act(() => clearNotLive());
    expect([activeDocReadOnlyReason(), result.current]).toEqual([null, null]);
  });

  it('that is said of a workspace document alone, the one it is about, and only where it is what holds it back', () => {
    const { result } = renderHook(() => useActiveDocReadOnlyReason());
    const answers = () => [activeDocReadOnlyReason(), result.current];
    const open = (record: object) =>
      act(() => useDocumentRegistry.setState({ entries: { [OPEN_DOC_ID]: { record: record as never, isLoading: false } } }));
    act(() => openReadOnlyDocument('not-here-yet'));

    open({ ...workspaceRecord('owner'), type: 'cached' }); // its offline copy
    expect(answers()).toEqual(['not-here-yet', 'not-here-yet']);
    open(workspaceRecord('viewer'));
    expect(answers()).toEqual(['view-only', 'view-only']);
    open({ ...workspaceRecord('owner'), type: 'local' }); // moved to this device
    expect(answers()).toEqual([null, null]);
    open(workspaceRecord('owner'));
    act(() => setMovingToTrash(OPEN_DOC_ID, true));
    expect(answers()).toEqual(['moving-to-trash', 'moving-to-trash']);
    act(() => setMovingToTrash(OPEN_DOC_ID, false));
    act(() => setNotLive('another', 'not-here-yet'));
    expect(answers()).toEqual([null, null]);
    act(() => {
      setNotLive(OPEN_DOC_ID, 'not-here-yet');
      useDocumentRegistry.setState({ activeDocumentId: null }); // a new, unsaved document
    });
    expect(answers()).toEqual([null, null]);
  });

  it('says to sign in first of a document that isn’t fully here, to somebody who is signed out', () => {
    useConnectionStore.setState({ token: null });
    expect(readOnlyExplanation('not-here-yet')).toBe(
      'This document isn’t fully on this device yet. You can edit it once you’re signed in.',
    );
    expect(cannotAddNotice('not-here-yet')).toBe(
      'This document isn’t fully on this device yet, so nothing can be added to it. You can edit it once you’re signed in.',
    );
  });

  it('each reason has its words, and one that keeps it from going live says when that ends', () => {
    useConnectionStore.setState({ token: 'signed in' });
    expect(readOnlyNotice('view-only')).toBe('This document is view only');
    expect(readOnlyNotice('moving-to-trash')).toBe('This document is moving to Trash');
    expect(readOnlyNotice('not-here-yet')).toBe('This document isn’t fully on this device yet');
    expect(readOnlyExplanation('view-only')).toBe('This document is view only');
    expect(readOnlyExplanation('not-here-yet')).toBe(
      'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.',
    );
    expect(cannotAddNotice('moving-to-trash')).toBe('This document is moving to Trash, so nothing can be added to it.');
    expect(cannotAddNotice('not-here-yet')).toBe(
      'This document isn’t fully on this device yet, so nothing can be added to it. You can edit it once your workspace can be reached.',
    );
    expect(readOnlyLabel('not-here-yet')).toBe('Can’t be edited yet');
    expect(readOnlyExplanation('content-lost')).toBe(
      'The workspace has lost this document’s content. You can edit it once a copy has been put back.',
    );
    expect(cannotAddNotice('content-lost')).toBe(
      'The workspace has lost this document’s content, so nothing can be added to it. You can edit it once a copy has been put back.',
    );
    expect(readOnlyLabel('content-lost')).toBe('Content lost');
  });
});
