import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNotificationStore } from '../store/notificationStore';
import { noticeNotSignedIn, noticeSignedIn } from './signedInNotice';

const shown = () => useNotificationStore.getState().notifications.map(({ severity, message }) => `${severity}: ${message}`);

/** Whether the page is out of view, with the event that says so. */
function setHidden(hidden: boolean): void {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => useNotificationStore.getState().dismissAll());
afterEach(() => vi.restoreAllMocks());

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

  it('waits until the page is in view again, and shows once', () => {
    setHidden(true);
    noticeSignedIn('Harbour Survey');
    expect(shown()).toEqual([]);
    setHidden(false);
    setHidden(true);
    setHidden(false);
    expect(shown()).toEqual(['success: You’re signed in to Harbour Survey.']);
  });
});

it('coming from the website without being signed in says so, and offers to sign in here', () => {
  noticeNotSignedIn();
  const [notice] = useNotificationStore.getState().notifications;
  expect(notice).toMatchObject({ severity: 'error', message: 'Signing in from the website didn’t work. Sign in here to go on.', actionLabel: 'Sign in' });
  const opened = vi.fn();
  window.addEventListener('docushark:open-cloud-connect', opened, { once: true });
  notice?.onAction?.();
  expect(opened).toHaveBeenCalledOnce();
});
