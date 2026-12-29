/**
 * Say which workspace somebody has just signed in to.
 *
 * A sign-in is approved in another tab, so it can finish while this page isn't
 * in view. The notice goes away by itself, so it waits until the page is.
 *
 * Somebody who came from the website, maybe through an invite, lands in an empty
 * document, with nothing to say that the workspace has any (`toDocuments`).
 */
import { useNotificationStore } from '../store/notificationStore';

export function noticeSignedIn(workspaceName?: string | null, { toDocuments = false } = {}): void {
  const message = workspaceName ? `You’re signed in to ${workspaceName}.` : 'You’re signed in.';
  const show = () => {
    const { success } = useNotificationStore.getState();
    if (!toDocuments) return void success(message);
    success(message, {
      actionLabel: 'Open Documents',
      onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-documents')),
      duration: 10000,
    });
  };
  // From hidden, the next change is to visible.
  if (document.hidden) document.addEventListener('visibilitychange', show, { once: true });
  else show();
}

/** Say that coming from the website didn't sign this editor in: otherwise it's an empty document, and nothing to say why. */
export function noticeNotSignedIn(): void {
  useNotificationStore.getState().error('Signing in from the website didn’t work. Sign in here to go on.', {
    actionLabel: 'Sign in',
    onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-cloud-connect')),
  });
}
