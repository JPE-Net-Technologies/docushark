/**
 * Emoji in PDFs, as small pictures (DSK-247).
 *
 * jsPDF can't draw a character outside the Basic Multilingual Plane with any
 * font, and most emoji live there. So an emoji is drawn as a picture of the
 * browser's own emoji, in colour, as on screen. It isn't selectable or
 * searchable.
 *
 * Every emoji takes the same width, `EMOJI_ADVANCE_EM`, whatever the emoji
 * font: a layout (the export's, Paper Mode's, a test's) then wraps the same
 * everywhere. Only drawing needs the pictures. The export makes them first,
 * asynchronously (`rasterizeEmoji`), and draws from the map.
 */

/** Every emoji's advance, in ems. */
export const EMOJI_ADVANCE_EM = 1.2;

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const NON_BMP = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;
const EMOJI_PRESENTATION = '\uFE0F';

/** `Intl.Segmenter`, typed here: the project's TypeScript lib predates it. Absent in old browsers. */
interface GraphemeSegmenter {
  segment(text: string): Iterable<{ segment: string }>;
}
const Segmenter = (
  Intl as unknown as { Segmenter?: new (locale: string, options: { granularity: 'grapheme' }) => GraphemeSegmenter }
).Segmenter;
const segmenter: GraphemeSegmenter | null = Segmenter ? new Segmenter('en', { granularity: 'grapheme' }) : null;

/** Whether `text` may hold an emoji: a quick test before splitting it into clusters. */
export function mayHaveEmoji(text: string): boolean {
  return EMOJI.test(text);
}

/** `text` as what a reader sees as single characters: an emoji with its joiners, modifiers and selectors is one. */
export function graphemes(text: string): string[] {
  if (!segmenter) return [...text];
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/**
 * Whether a cluster is drawn as a picture: an emoji outside the BMP, one
 * asking for emoji presentation (U+FE0F), or one no font here has
 * (`covered(cp)` false for its first character). An emoji-capable symbol a
 * font has, such as ©, stays text.
 */
export function isPictureEmoji(cluster: string, covered: (cp: number) => boolean): boolean {
  if (!EMOJI.test(cluster)) return false;
  if (NON_BMP.test(cluster) || cluster.includes(EMOJI_PRESENTATION)) return true;
  return !covered(cluster.codePointAt(0)!);
}

/** The emoji clusters in `strings` that may be drawn as pictures (a superset is fine). */
export function emojiClusters(strings: readonly string[], covered: (cp: number) => boolean): Set<string> {
  const out = new Set<string>();
  for (const text of strings) {
    if (!mayHaveEmoji(text)) continue;
    for (const cluster of graphemes(text)) if (isPictureEmoji(cluster, covered)) out.add(cluster);
  }
  return out;
}

/** The picture's size in pixels: crisp at the sizes text is printed. */
const PICTURE_PX = 96;
const EMOJI_FONT = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla", sans-serif';

/**
 * A PNG data URL of each cluster, drawn by the browser. Empty where there's
 * no canvas to draw with (tests, some workers): those emoji are left out of
 * the PDF, and the export says so.
 */
export async function rasterizeEmoji(clusters: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (typeof OffscreenCanvas === 'undefined') return out;
  for (const cluster of clusters) {
    try {
      const canvas = new OffscreenCanvas(PICTURE_PX, PICTURE_PX);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.font = `${Math.round(PICTURE_PX * 0.82)}px ${EMOJI_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(cluster, PICTURE_PX / 2, PICTURE_PX / 2);
      out.set(cluster, await dataUrlOf(await canvas.convertToBlob({ type: 'image/png' })));
    } catch {
      // Left out, and reported.
    }
  }
  return out;
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}
