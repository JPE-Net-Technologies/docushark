/**
 * The sidebar's workspace entries follow the session, not the socket (DSK-94),
 * and a view whose entry goes returns to All documents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DocumentsHome } from './DocumentsHome';
import { clearRememberedWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { webClient } from '../../api/webClient';

const signInTo = (id: string) =>
  useConnectionStore.getState().setToken(`x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`, null);
const meta = (id: string) => ({ id, name: id, pageCount: 1, createdAt: 0, modifiedAt: 0 });

/** The sidebar entry with this label, if shown. */
const entry = (label: string) =>
  [...document.querySelectorAll('nav button')].find((b) => b.textContent?.includes(label)) as HTMLElement | undefined;
/** The heading naming the view shown. */
const viewTitle = () => document.querySelector('.dh-crumb strong')?.textContent;

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  // Signed in, the rail's workspace switcher lists the account's workspaces.
  vi.spyOn(webClient, 'listWorkspaces').mockResolvedValue([]);
  useDocumentRegistry.getState().reset();
  useConnectionStore.getState().reset();
  clearRememberedWorkspaceId();
});

afterEach(async () => {
  // Its answer lands before the page goes.
  await act(async () => {});
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the sidebar's workspace entries (DSK-94)", () => {
  it('show while the session is usable, with no workspace document open', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    expect(entry('Cloud')).toBeDefined();
    expect(entry('Shared with me')).toBeDefined();
  });

  it('show Offline once a dropped connection makes documents offline, and Cloud keeps them', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    act(() => useDocumentRegistry.getState().convertToCached('plan'));
    expect(entry('Offline')).toBeDefined();
    fireEvent.click(entry('Cloud')!);
    expect(screen.getByText('plan')).toBeDefined();
  });

  it('go when the session ends, and a view of one returns to All documents', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerLocal(meta('mine'));
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    fireEvent.click(entry('Cloud')!);
    expect(viewTitle()).toBe('Cloud');
    act(() => useConnectionStore.getState().reset());
    expect(entry('Cloud')).toBeUndefined();
    expect(viewTitle()).toBe('All documents');
    expect(screen.getByText('mine')).toBeDefined();
  });

  it('return the Offline view to All documents once its last document is back in sync', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    useDocumentRegistry.getState().convertToCached('plan');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    fireEvent.click(entry('Offline')!);
    expect(viewTitle()).toBe('Offline');
    act(() => useDocumentRegistry.getState().promoteCachedToRemote('plan'));
    expect(entry('Offline')).toBeUndefined();
    expect(viewTitle()).toBe('All documents');
  });

  it('show Offline while documents are kept offline here, signed in or not', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    useDocumentRegistry.getState().convertToCached('plan');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    act(() => useConnectionStore.getState().reset());
    expect(entry('Cloud')).toBeUndefined();
    expect(entry('Offline')).toBeDefined();
  });
});
