import type { Permission } from '../../types/DocumentRegistry';
import type { ConfirmOptions } from '../confirm/confirmStore';

/** Whose the document is now, and what they can do with it once it's somebody else's. */
export type OwnerNow =
  | { who: 'you'; afterwards: Permission }
  /** `name` is null where nobody knows it; `left`: they aren't in the workspace any more. */
  | { who: 'somebody'; name: string | null; left: boolean; afterwards: Permission }
  /** No owner on record, which leaves it to everybody in the workspace. */
  | { who: 'nobody' }
  /** An integration made it, and there's no person to lose anything. */
  | { who: 'integration' };

/**
 * The question before `to` becomes a document's owner. It names whoever loses something by it:
 * the owner now, who isn't always the person asked. The workspace's owner can do this with
 * anybody's document, and whose it was isn't on it any more after that (`handedOver`).
 *
 * `unsaved`: there are changes in the list that whoever asks couldn't save afterwards.
 */
export function makeOwnerQuestion(to: string, now: OwnerNow, unsaved: boolean): ConfirmOptions {
  const before = now.who === 'you' ? 'you' : now.who === 'somebody' ? now.name : null;
  const details = whatChanges(to, now, unsaved);
  return {
    title: `Make ${to} the owner?`,
    message: `${to} becomes this document’s owner${before ? ` instead of ${before}` : ''}.`,
    ...(details ? { details } : {}),
    confirmLabel: 'Make owner',
    danger: true,
  };
}

function whatChanges(to: string, now: OwnerNow, unsaved: boolean): string | null {
  switch (now.who) {
    case 'integration':
      return null;
    case 'nobody':
      return 'Everybody in the workspace can open it now. After this, only the people listed here can.';
    case 'you':
      if (now.afterwards === 'owner') return 'You can still manage it, because you own the workspace.';
      return [
        `You ${whatIsLeft(now.afterwards)}`,
        `Only ${to} or the workspace’s owner can make you its owner again.`,
        ...(unsaved ? ['The changes you haven’t saved here are lost.'] : []),
      ].join(' ');
    case 'somebody': {
      const who = now.name ?? 'Its owner until now';
      if (now.left) return `${who} has left the workspace, so nothing changes for them.`;
      if (now.afterwards === 'owner') return `${who} can still manage it, because they own the workspace.`;
      return `${who} ${whatIsLeft(now.afterwards)}`;
    }
  }
}

function whatIsLeft(afterwards: Exclude<Permission, 'owner'>): string {
  switch (afterwards) {
    case 'editor':
      return 'can still edit it, but no longer share, publish or delete it.';
    case 'viewer':
      return 'can still open it, but no longer change it.';
    case 'none':
      return 'can’t open it any more, unless you share it with them.';
  }
}
