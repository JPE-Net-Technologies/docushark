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
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { saveConnection } from '../../api/relayConnection';
import { webClient } from '../../api/webClient';
import { opener } from '../../platform/opener';

const tokenOf = (id: string) => `x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`;
const signInTo = (id: string) => useConnectionStore.getState().setToken(tokenOf(id), null);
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
  useRelayDocumentStore.getState().setProvider(null);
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

describe("the workspace menu's way to one of their own", () => {
  it('opens the page that sets one up, on the site this device signed in to', async () => {
    await saveConnection('https://relay.example', 'token', { cloudBaseUrl: 'https://site.example/' });
    vi.spyOn(webClient, 'listWorkspaces').mockResolvedValue([
      { id: 'ws-a', name: 'Harbour Survey', slug: null, region: 'yyz', role: 'member' },
    ]);
    const open = vi.spyOn(opener, 'openExternalUrl').mockResolvedValue(true);
    signInTo('ws-a');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await act(async () => {});
    await act(async () => fireEvent.click(document.querySelector('.dh-switch')!));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create your own workspace' }));
    expect(open.mock.calls).toEqual([['https://site.example/onboard']]);
  });
});

describe('after switching to another workspace', () => {
  it('nothing of the one before stays in the sidebar: not its name, nor its storage', async () => {
    const answers: ((usage: object) => void)[] = [];
    const getUsage = () => new Promise((resolve) => answers.push(resolve));
    // As a switch does it: the name is saved first, then the token changes, and the session stays signed in.
    const switchTo = async (id: string, workspaceName: string) => {
      await act(async () => {
        await saveConnection('https://relay.test', tokenOf(id), { workspaceName });
        signInTo(id);
        useRelayDocumentStore.getState().setProvider({ getUsage } as never);
      });
    };
    const sidebar = () => document.querySelector('.dh-switch')!.textContent! + document.querySelector('.dh-storage')!.textContent!;

    await switchTo('ws-a', 'Harbour Survey');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await act(async () => answers[0]!({ storageBytes: 3 * 1024 ** 3, storageQuota: 9 * 1024 ** 3 }));
    expect(sidebar()).toContain('Harbour Survey');
    expect(sidebar()).toContain('3.00 GB');

    await switchTo('ws-b', 'Tidewater Trust');
    expect(sidebar()).toContain('Tidewater Trust');
    expect(sidebar()).not.toContain('Harbour Survey');
    expect(sidebar()).not.toContain('3.00 GB');
    await act(async () => answers[1]!({ storageBytes: 5 * 1024 ** 3, storageQuota: 9 * 1024 ** 3 }));
    expect(sidebar()).toContain('5.00 GB');
  });
});
