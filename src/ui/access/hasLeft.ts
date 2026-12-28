import type { WorkspaceMember } from '../../api/webClient';

/**
 * Whether somebody a document names isn't in the workspace any more. Nobody can say so without
 * the list of its people (still loading, or a workspace that has none), and a document an
 * integration made belongs to `service:…`, which was never in it.
 */
export function hasLeft(userId: string | undefined, roster: WorkspaceMember[]): boolean {
  if (!userId || roster.length === 0 || userId.startsWith('service:')) return false;
  return !roster.some((m) => m.userId === userId);
}
