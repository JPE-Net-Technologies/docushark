/**
 * The canvas toolbar on a read-only document offers no tools, and says why: a
 * viewer has view-only access; a document on its way to Trash is moving there,
 * and one that isn't fully on this device yet is waiting for the workspace,
 * which are not questions of access.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { CanvasToolbar } from './CanvasToolbar';
import { useDocumentRegistry } from '../store/documentRegistry';
import { setMovingToTrash, useMovingToTrashStore } from '../store/movingToTrash';
import { useConnectionStore } from '../store/connectionStore';
import { clearNotLive, setNotLive } from '../store/notLive';
import { useTransferStore } from '../store/transferStore';

const ID = 'doc-x';

function openWorkspaceDocument(permission: 'owner' | 'viewer') {
  useDocumentRegistry
    .getState()
    .registerRemote({ id: ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never, 'relay-1', permission as never);
  useDocumentRegistry.getState().setActiveDocument(ID);
}

/** The Access group's label: its text, and its tooltip's name and description. */
function accessLabel() {
  const label = document.querySelector<HTMLElement>('.canvas-toolbar-viewonly');
  return (
    label && {
      text: label.textContent,
      tip: label.getAttribute('data-tip'),
      description: label.getAttribute('data-tip-description'),
    }
  );
}

const rectangleTool = () => screen.queryByRole('button', { name: /^Rectangle/ });

afterEach(() => {
  cleanup();
  useMovingToTrashStore.setState({ moving: {} });
  clearNotLive();
  useTransferStore.getState().reset();
  useDocumentRegistry.setState({ activeDocumentId: null, entries: {} });
});

describe('the canvas toolbar on a read-only document', () => {
  it('says View only to a viewer', () => {
    openWorkspaceDocument('viewer');
    render(<CanvasToolbar />);

    expect(rectangleTool()).toBeNull();
    expect(accessLabel()).toEqual({
      text: 'View only',
      tip: 'View only',
      description: 'You have view-only access to this document.',
    });
  });

  it('says Moving to Trash… while the document moves, and gives the tools back when the move ends', () => {
    openWorkspaceDocument('owner');
    render(<CanvasToolbar />);
    expect(rectangleTool()).not.toBeNull();
    expect(accessLabel()).toBeNull();

    act(() => setMovingToTrash(ID, true));
    expect(rectangleTool()).toBeNull();
    expect(accessLabel()).toEqual({
      text: 'Moving to Trash…',
      tip: 'Moving to Trash',
      description: 'This document is moving to Trash.',
    });

    act(() => setMovingToTrash(ID, false));
    expect(rectangleTool()).not.toBeNull();
    expect(accessLabel()).toBeNull();
  });

  it.each([
    ['not-here-yet', 'Can’t be edited yet', 'This document isn’t fully on this device yet. You can edit it once your workspace can be reached.'],
    ['content-lost', 'Content lost', 'The workspace has lost this document’s content. You can edit it once a copy has been put back.'],
  ] as const)('says why it can’t go live (%s), and until when, and gives the tools back when it can', (reason, label, description) => {
    useConnectionStore.setState({ token: 'signed in' });
    openWorkspaceDocument('owner');
    render(<CanvasToolbar />);

    act(() => setNotLive(ID, reason));
    expect(rectangleTool()).toBeNull();
    expect(accessLabel()).toEqual({ text: label, tip: label, description });

    act(() => clearNotLive());
    expect(rectangleTool()).not.toBeNull();
    expect(accessLabel()).toBeNull();
  });

  it('says Moving to Personal… while the document moves there, and gives the tools back when the move fails', () => {
    openWorkspaceDocument('owner');
    render(<CanvasToolbar />);

    act(() => useTransferStore.getState().begin(ID, 'to-personal'));
    expect(rectangleTool()).toBeNull();
    expect(accessLabel()).toEqual({
      text: 'Moving to Personal…',
      tip: 'Moving to Personal',
      description: 'This document is moving to Personal.',
    });

    act(() => useTransferStore.getState().fail('no'));
    expect(rectangleTool()).not.toBeNull();
    expect(accessLabel()).toBeNull();
  });

  it('leaves the tools alone while it moves to the workspace, or another document moves', () => {
    openWorkspaceDocument('owner');
    render(<CanvasToolbar />);
    act(() => useTransferStore.getState().begin(ID, 'to-relay'));
    expect(accessLabel()).toBeNull();
    act(() => useTransferStore.getState().begin('another', 'to-personal'));
    expect(accessLabel()).toBeNull();
  });
});
