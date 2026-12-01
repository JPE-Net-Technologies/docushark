/**
 * The name to record in a document's `ownerName` / `lastModifiedByName` for a
 * user, or `undefined` when there's none to record.
 *
 * A user signed in without a display name has their account id as
 * `displayName`: the relay reports the id as the username, since tokens carry
 * no name. An id in a name field showed as a name everywhere. Names are
 * resolved from the workspace directory when shown (JP-459), so recording
 * none beats recording the id.
 */
export function recordableName(
  user: { id: string; displayName: string } | null | undefined
): string | undefined {
  if (!user?.displayName || user.displayName === user.id) return undefined;
  return user.displayName;
}
