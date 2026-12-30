import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionStore } from '../store/connectionStore';
import { useNotificationStore } from '../store/notificationStore';
import { confirmDialog, useConfirmStore } from '../ui/confirm/confirmStore';
import { noticeNotSignedIn, noticeSignedIn, noticeStillSignedIn } from './signedInNotice';

const shown = () => useNotificationStore.getState().notifications.map(({ severity, message }) => `${severity}: ${message}`);

/** Whether the page is out of view, with the event that says so. */
function setHidden(hidden: boolean): void {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Signed in to this workspace, or to none. */
function setWorkspace(id: string | null): void {
  const token = id && `x.${btoa(JSON.stringify({ sub: 'me', wsp: [{ id, role: 'member' }] }))}.x`;
  useConnectionStore.getState().setToken(token, token ? Date.now() + 3_600_000 : null);
}

beforeEach(() => useNotificationStore.getState().dismissAll());
afterEach(() => {
  vi.restoreAllMocks();
  setWorkspace(null);
});

describe('noticeSignedIn', () => {
  it('names the workspace, if it has a name', () => {
    noticeSignedIn('Harbour Survey');
    noticeSignedIn(null);
    expect(shown()).toEqual(['success: You’re signed in to Harbour Survey.', 'success: You’re signed in.']);
  });

  it('offers the documents to somebody who came from the website, and long enough to press it', () => {
    noticeSignedIn('Harbour Survey');
    noticeSignedIn('Harbour Survey', { toDocuments: true });
    const [plain, offer] = useNotificationStore.getState().notifications;
    expect(plain?.actionLabel).toBeUndefined();
    expect(offer).toMatchObject({ message: 'You’re signed in to Harbour Survey.', actionLabel: 'Open Documents', duration: 10000 });
    const opened = vi.fn();
    window.addEventListener('docushark:open-documents', opened, { once: true });
    offer?.onAction?.();
    expect(opened).toHaveBeenCalledOnce();
  });

});

it('coming from the website without being signed in says so, and offers to sign in here', () => {
  noticeNotSignedIn();
  const [notice] = useNotificationStore.getState().notifications;
  expect(notice).toMatchObject({ severity: 'error', message: 'Signing in from the website didn’t work. Sign in here to go on.', actionLabel: 'Sign in' });
  expect(notice?.duration).toBeGreaterThanOrEqual(10_000);
  const opened = vi.fn();
  window.addEventListener('docushark:open-cloud-connect', opened, { once: true });
  notice?.onAction?.();
  expect(opened).toHaveBeenCalledOnce();
});

it('and where the editor was signed in already, says to which workspace', () => {
  noticeStillSignedIn('Harbour Survey');
  noticeStillSignedIn(null);
  expect(shown()).toEqual([
    'warning: Signing in from the website didn’t work. You’re still signed in to Harbour Survey.',
    'warning: Signing in from the website didn’t work. You’re still signed in.',
  ]);
  expect(useNotificationStore.getState().notifications[0]?.actionLabel).toBeUndefined();
});

describe.each([
  ['signed in', () => noticeSignedIn('Harbour Survey', { toDocuments: true }), 'Open Documents'],
  ['not signed in', noticeNotSignedIn, 'Sign in'],
  ['still signed in', () => noticeStillSignedIn('Harbour Survey'), undefined],
])('%s: the notice waits until it can be seen, whole, and shows once', (_, notice, button) => {
  const buttons = () => useNotificationStore.getState().notifications.map(({ actionLabel }) => actionLabel);

  it('when the page is out of view', () => {
    setHidden(true);
    notice();
    expect(shown()).toEqual([]);
    setHidden(false);
    setHidden(true);
    setHidden(false);
    expect(buttons()).toEqual([button]);
  });

  it('when a question covers it, as on a phone’s first visit', () => {
    void confirmDialog({ title: 'Mobile preview' });
    void confirmDialog({ title: 'Another' });
    notice();
    setHidden(true);
    useConfirmStore.getState()._resolve(false);
    setHidden(false);
    expect(shown()).toEqual([]);
    useConfirmStore.getState()._resolve(false);
    expect(buttons()).toEqual([button]);
  });

  it.each([
    ['signed in', null, 'ws1'],
    ['signed out', 'ws1', null],
    ['switched workspace', 'ws1', 'ws2'],
  ])('and isn’t shown if somebody has %s by then', (__, before, after) => {
    setWorkspace(before);
    setHidden(true);
    notice();
    setWorkspace(after);
    setHidden(false);
    expect(shown()).toEqual([]);
  });
});
