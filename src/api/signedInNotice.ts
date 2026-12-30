/**
 * Say which workspace somebody has signed in to, or that coming from the
 * website didn't sign them in.
 *
 * Somebody who came from the website, maybe through an invite, lands in an empty
 * document, with nothing to say that the workspace has any (`toDocuments`).
 */
import { tokenWorkspaceId } from '../store/documentWorkspace';
import { useNotificationStore } from '../store/notificationStore';
import { useConfirmStore } from '../ui/confirm/confirmStore';

/** Long enough to read it, look for the button and press it. */
const WITH_A_WAY_ON = 10_000;

export function noticeSignedIn(workspaceName?: string | null, { toDocuments = false } = {}): void {
  const message = workspaceName ? `You’re signed in to ${workspaceName}.` : 'You’re signed in.';
  whenSeenInThisSession(() => {
    const { success } = useNotificationStore.getState();
    if (!toDocuments) return void success(message);
    success(message, {
      actionLabel: 'Open Documents',
      onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-documents')),
      duration: WITH_A_WAY_ON,
    });
  });
}

/** Say that coming from the website didn't sign this editor in: otherwise it's an empty document, and nothing to say why. */
export function noticeNotSignedIn(): void {
  whenSeenInThisSession(() =>
    useNotificationStore.getState().error('Signing in from the website didn’t work. Sign in here to go on.', {
      actionLabel: 'Sign in',
      onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-cloud-connect')),
    }),
  );
}

/** The same, where the editor was signed in already, maybe to another workspace than the one chosen there. */
export function noticeStillSignedIn(workspaceName?: string | null): void {
  whenSeenInThisSession(() =>
    useNotificationStore
      .getState()
      .warning(`Signing in from the website didn’t work. You’re still signed in${workspaceName ? ` to ${workspaceName}` : ''}.`),
  );
}

/** {@link whenSeen}, unless somebody has signed in, out or to another workspace by then. Whatever did that has said so. */
function whenSeenInThisSession(show: () => void): void {
  const workspaceId = tokenWorkspaceId();
  whenSeen(() => {
    if (tokenWorkspaceId() === workspaceId) show();
  });
}

/**
 * A notice goes away by itself, so its time starts when it can be seen: a
 * sign-in is approved in another tab, so it can finish while this page isn't in
 * view, and a question covers the notices, as the one on a phone's first visit
 * does.
 */
export function whenSeen(show: () => void): void {
  const isCovered = () => document.hidden || useConfirmStore.getState().current !== null;
  if (!isCovered()) return show();
  const check = () => {
    if (isCovered()) return;
    document.removeEventListener('visibilitychange', check);
    stopListening();
    show();
  };
  const stopListening = useConfirmStore.subscribe(check);
  document.addEventListener('visibilitychange', check);
}
