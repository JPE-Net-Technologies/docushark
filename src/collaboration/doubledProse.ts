/** A writing page that holds its text twice, after two histories of it merged (JP-338). */

import type { XmlFragment } from 'yjs';

/**
 * Half the number of blocks, if the second half repeats the first exactly, else
 * null. With at least two blocks a half: two equal paragraphs can be meant.
 */
export function doubledHalf(fragment: XmlFragment): number | null {
  const blocks = fragment.toArray();
  const half = blocks.length / 2;
  if (half < 2 || !Number.isInteger(half)) return null;
  const [first, second] = [blocks.slice(0, half), blocks.slice(half)].map((part) => part.map(String).join(''));
  return first && first === second ? half : null;
}
