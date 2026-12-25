/**
 * A colour for each person in a shared document: their pointer, their caret in
 * the writing, and their badge.
 *
 * Fixed colours rather than a hue worked out from the id: every one holds white
 * text (4.5:1 or better), and none is the violet that marks an agent's changes.
 * Six-digit hex, because the caret's selection adds its own transparency to it.
 */
export const PERSON_COLORS = [
  '#1d5fd1', // blue
  '#b4460f', // orange
  '#0a7a4f', // green
  '#be1a5d', // pink
  '#0e6f8c', // teal
  '#8a5a00', // ochre
  '#b91c1c', // red
  '#4b6a10', // olive
  '#51607a', // slate
  '#7a3b2e', // brown
] as const;

/**
 * The colour for `userId`. Given the workspace's members in a settled order,
 * people take the colours in turn, so no two share one until they run out;
 * otherwise the id picks one, the same on every device.
 */
export function personColor(userId: string, memberIds: readonly string[] = []): string {
  const place = memberIds.indexOf(userId);
  if (place >= 0) return PERSON_COLORS[place % PERSON_COLORS.length]!;
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (Math.imul(hash, 31) + userId.charCodeAt(i)) | 0;
  return PERSON_COLORS[Math.abs(hash) % PERSON_COLORS.length]!;
}
