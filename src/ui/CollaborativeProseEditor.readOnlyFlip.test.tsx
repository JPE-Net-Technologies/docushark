/**
 * The collab editor's mirror of its fragment into the page's copy: once when it
 * opens, on every change after that, and never for a read-only flip.
 *
 * A document on its way to Trash turns read-only, and the editor follows with
 * `setEditable(false)`. Tiptap emits `update` for that with an empty
 * transaction, and the editor's mirror took it for an edit: it marked the prose
 * changed, and autosave rewrote the stored copy two seconds later, in the
 * middle of the move. On a slow delete, that copy then stayed behind.
 *
 * Yet the same empty update, from the `setEditable` the editor runs as it
 * opens, was the only one to report the fragment it opened on: y-prosemirror
 * renders it before `onUpdate` is attached. A write that landed while the page
 * was closed must still reach the page's copy, and be saved.
 *
 * A real `YjsDocument`, session and Tiptap editor. Only the network is mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';

vi.mock('../collaboration/UnifiedSyncProvider', () => ({
  UnifiedSyncProvider: vi.fn(function () { return ({
    connect: vi.fn(),
    destroy: vi.fn(),
    isReady: () => false,
    setLocalAwareness: vi.fn(),
    onAwarenessChange: () => () => {},
    updateCursor: vi.fn(),
    updateSelection: vi.fn(),
    joinDocument: vi.fn(),
    requestSync: vi.fn(),
  }); }),
}));
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: vi.fn(function () { return ({ whenSynced: Promise.resolve(), destroy: vi.fn() }); }),
}));
vi.mock('../store/relayDocumentStore', () => ({
  useRelayDocumentStore: {
    getState: () => ({
      setHostConnected: vi.fn(),
      setError: vi.fn(),
      setAuthenticated: vi.fn(),
      handleDocumentEvent: vi.fn(),
      setProvider: vi.fn(),
      clearRelayDocuments: vi.fn(),
    }),
  },
}));
vi.mock('../store/connectionStore', () => {
  const state = {
    status: 'authenticated' as const,
    setHost: vi.fn(),
    reset: vi.fn(),
    setToken: vi.fn(),
    token: null,
    tokenExpiresAt: null,
  };
  const useConnectionStore = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state, subscribe: () => () => {} },
  );
  return {
    useConnectionStore,
    isRelayAuthenticated: () => state.status === 'authenticated',
    startTokenExpirationMonitor: vi.fn(),
    stopTokenExpirationMonitor: vi.fn(),
    muteConnectionToasts: vi.fn(),
  };
});
vi.mock('../store/presenceStore', () => ({
  usePresenceStore: {
    getState: () => ({ setLocalUser: vi.fn(), clearRemoteUsers: vi.fn(), syncRemoteUsers: vi.fn() }),
  },
}));
vi.mock('../store/persistenceStore', () => ({ applyRemoteDocumentName: vi.fn() }));

import { useCollaborationStore } from '../collaboration/collaborationStore';
import { registerOpenDocumentIdSource } from '../collaboration/openDocumentSource';
import { useDocumentRegistry } from '../store/documentRegistry';
import { setMovingToTrash, useMovingToTrashStore } from '../store/movingToTrash';
import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useRichTextStore } from '../store/richTextStore';
import { CollaborativeProseEditor } from './CollaborativeProseEditor';

const DOC = 'workspace-doc';
const PAGE = 'rt-page-1';

let editor: Editor | null = null;

const microtasks = () => act(async () => {});
const isDirty = () => useRichTextStore.getState().isDirty;
const mirrored = () => useRichTextPagesStore.getState().pages[PAGE]?.content;
const session = () => useCollaborationStore.getState().getYjsDocument()!.getDoc();

/** The workspace document, owned by this user, its prose page's copy holding `pageCopy`. */
function workspaceDocument(pageCopy: string) {
  act(() => {
    useDocumentRegistry
      .getState()
      .registerRemote({ id: DOC, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never, 'relay-1', 'owner' as never);
    useDocumentRegistry.getState().setActiveDocument(DOC);
    useRichTextPagesStore.setState({
      pages: { [PAGE]: { id: PAGE, name: 'Prose', content: pageCopy, createdAt: 0, modifiedAt: 0 } },
      pageOrder: [PAGE],
      activePageId: PAGE,
    } as never);
  });
}

/** A paragraph in the page's fragment: a write that landed while the page was closed. */
function writeToFragment(text: string) {
  const ydoc = session();
  ydoc.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    ydoc.getXmlFragment(`prose:${PAGE}`).insert(0, [paragraph]);
  });
}

/** Open the page in the editor. */
async function mountEditor() {
  await act(async () => {
    render(
      <CollaborativeProseEditor
        ydoc={session()}
        field={`prose:${PAGE}`}
        pageId={PAGE}
        onEditorReady={(ready) => {
          if (ready) editor = ready;
        }}
      />,
    );
  });
  await microtasks();
  expect(editor).not.toBeNull();
}

/** The workspace document open in the editor, with a change typed and saved. */
async function openDocumentInEditor() {
  workspaceDocument('<p></p>');
  await mountEditor();
  act(() => {
    editor!.commands.insertContent('Written before the move');
  });
  await microtasks();
  // Saved: the prose is as stored.
  act(() => useRichTextStore.getState().clearDirty());
}

beforeEach(() => {
  editor = null;
  registerOpenDocumentIdSource(() => DOC);
  act(() => {
    useCollaborationStore.getState().stopSession?.();
    usePageStore.getState().reset();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null } as never);
    useRichTextStore.getState().reset();
    useMovingToTrashStore.setState({ moving: {} });
    useCollaborationStore.getState().startSession({
      serverUrl: 'ws://localhost:9876/ws',
      documentId: DOC,
      token: 'test-token',
      user: { id: 'u', name: 'U', color: '#fff' },
    });
    useCollaborationStore.getState().getYjsDocument()!.rebindActivePage('p1');
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useCollaborationStore.getState().stopSession?.();
    useMovingToTrashStore.setState({ moving: {} });
    useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
  });
});

describe('the collab editor turning read-only and back', () => {
  it('leaves the prose unchanged: nothing to save', async () => {
    await openDocumentInEditor();
    const content = JSON.stringify(useRichTextStore.getState().content);
    const text = mirrored();
    // The flip still emits `update`: the editor chrome follows it.
    const updates = vi.fn();
    editor!.on('update', updates);

    act(() => setMovingToTrash(DOC, true));
    await microtasks();
    expect(editor!.isEditable).toBe(false);
    expect(updates).toHaveBeenCalled();
    expect(isDirty()).toBe(false);

    // The move ends without a delete: editable again, and still nothing to save.
    act(() => setMovingToTrash(DOC, false));
    await microtasks();
    expect(editor!.isEditable).toBe(true);
    expect(isDirty()).toBe(false);
    expect(JSON.stringify(useRichTextStore.getState().content)).toBe(content);
    expect(mirrored()).toBe(text);
  });

  it('a change typed afterwards is still one to save', async () => {
    await openDocumentInEditor();
    act(() => setMovingToTrash(DOC, true));
    act(() => setMovingToTrash(DOC, false));
    await microtasks();

    act(() => {
      editor!.commands.insertContent(' and after');
    });
    await microtasks();
    expect(isDirty()).toBe(true);
    expect(mirrored()).toContain('and after');
  });

  it('never mirrors, even when the page’s copy is not the editor’s', async () => {
    await openDocumentInEditor();
    // A copy the editor didn't write: a flip leaves it as it is.
    act(() => useRichTextPagesStore.getState().updatePageContent(PAGE, '<p>Written elsewhere</p>'));

    act(() => setMovingToTrash(DOC, true));
    await microtasks();
    act(() => setMovingToTrash(DOC, false));
    await microtasks();
    expect(mirrored()).toBe('<p>Written elsewhere</p>');
    expect(isDirty()).toBe(false);
  });
});

describe('the collab editor opening on its fragment', () => {
  it('mirrors prose the page’s copy lacks, and marks it to save', async () => {
    workspaceDocument('<p>Stale copy</p>');
    writeToFragment('From the workspace');
    await mountEditor();

    expect(mirrored()).toBe('<p>From the workspace</p>');
    expect(isDirty()).toBe(true);
    expect(JSON.stringify(useRichTextStore.getState().content)).toContain('From the workspace');
  });

  it('mirrors without marking when the page opens on its way to Trash', async () => {
    workspaceDocument('<p>Stale copy</p>');
    writeToFragment('From the workspace');
    act(() => setMovingToTrash(DOC, true));
    await mountEditor();

    expect(editor!.isEditable).toBe(false);
    expect(mirrored()).toBe('<p>From the workspace</p>');
    expect(JSON.stringify(useRichTextStore.getState().content)).toContain('From the workspace');
    expect(isDirty()).toBe(false);
  });

  it('marks nothing when the page’s copy already has it', async () => {
    workspaceDocument('<p>From the workspace</p>');
    writeToFragment('From the workspace');
    await mountEditor();

    expect(mirrored()).toBe('<p>From the workspace</p>');
    expect(useRichTextPagesStore.getState().pages[PAGE]?.modifiedAt).toBe(0);
    expect(isDirty()).toBe(false);
  });
});
