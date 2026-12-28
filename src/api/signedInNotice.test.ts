import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNotificationStore } from '../store/notificationStore';
import { noticeSignedIn } from './signedInNotice';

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
