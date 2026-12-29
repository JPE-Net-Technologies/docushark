/** A moment as people write it: "12 December, 14:05", with the year when it isn't this one. */
export function formatMoment(ms: number, { seconds = false }: { seconds?: boolean } = {}): string {
  const date = new Date(ms);
  const isThisYear = date.getFullYear() === new Date().getFullYear();
  const day = date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    ...(isThisYear ? {} : { year: 'numeric' }),
  });
  const time = date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
  });
  return `${day}, ${time}`;
}

/** Two moments, told apart by their seconds when they read the same without. */
export function formatMoments(a: number, b: number): [string, string] {
  const seconds = formatMoment(a) === formatMoment(b);
  return [formatMoment(a, { seconds }), formatMoment(b, { seconds })];
}
