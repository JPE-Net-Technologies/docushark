/**
 * Say which workspace somebody has just signed in to.
 *
 * A sign-in is approved in another tab, so it can finish while this page isn't
 * in view. The notice goes away by itself, so it waits until the page is.
 */
import { useNotificationStore } from '../store/notificationStore';

export function noticeSignedIn(workspaceName?: string | null): void {
  const show = () => {
    useNotificationStore.getState().success(workspaceName ? `You’re signed in to ${workspaceName}.` : 'You’re signed in.');
  };
  // From hidden, the next change is to visible.
  if (document.hidden) document.addEventListener('visibilitychange', show, { once: true });
  else show();
}
