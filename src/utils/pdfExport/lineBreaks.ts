/**
 * Where a line of PDF text may break (DSK-247).
 *
 * Text breaks at spaces, and Chinese, Japanese and Korean text between any
 * two of its characters, as browsers break it, since it doesn't put spaces
 * between words. Two rules from CJK typesetting (kinsoku) keep that tidy: no
 * line starts with a closing bracket, a stop or a small kana, and none ends
 * with an opening bracket. A text in a script that breaks at spaces splits
 * exactly as it did before (`text.split(/( +)/)`).
 */

import { graphemes } from './emoji';

/** Whether CJK text may break before and after `cp`. */
export function isCjkBreakable(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul jamo
    (cp >= 0x2e80 && cp <= 0x2fff) || // radicals, Kangxi, ideographic description
    (cp >= 0x3000 && cp <= 0x33ff) || // CJK punctuation, kana, bopomofo, compatibility jamo, enclosed CJK
    (cp >= 0x3400 && cp <= 0x4dbf) || // Han, extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // Han
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul jamo extended A
    (cp >= 0xac00 && cp <= 0xd7ff) || // Hangul syllables, jamo extended B
    (cp >= 0xf900 && cp <= 0xfaff) || // Han compatibility
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compatibility forms
    (cp >= 0xff00 && cp <= 0xffef) || // fullwidth and halfwidth forms
    (cp >= 0x20000 && cp <= 0x3ffff) // Han, extensions B and on
  );
}

const codePoints = (chars: string): Set<number> => new Set([...chars].map((ch) => ch.codePointAt(0)!));

/** What a line mustn't start with: closing brackets and quotes, stops, small kana, iteration and length marks. */
const NO_LINE_START = codePoints(
  '、。，．・：；？！゛゜ヽヾゝゞ々〻ー‐゠–〜～…‥）〕］｝〉》」』】〙〗〟’”｠»' +
    'ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶㇰㇱㇲㇳㇴㇵㇶㇷㇸㇹㇺㇻㇼㇽㇾㇿ' +
    ',.!?:;)]}%',
);

/** What a line mustn't end with: opening brackets and quotes. */
const NO_LINE_END = codePoints('（〔［｛〈《「『【〘〖〝‘“｟«([{');

function lastCodePoint(text: string): number {
  return [...text].pop()!.codePointAt(0)!;
}

/**
 * Whether a line may break between an equation and the text on that side of
 * it. It stays with a word or punctuation it touches, as in "($x$)," and
 * "$n$-th"; CJK text breaks as it does between its own characters.
 */
export function breaksBesideEquation(text: string, side: 'before' | 'after'): boolean {
  const cp = side === 'before' ? lastCodePoint(text) : text.codePointAt(0)!;
  if (cp === 0x20) return true;
  if (!isCjkBreakable(cp)) return false;
  return side === 'before' ? !NO_LINE_END.has(cp) : !NO_LINE_START.has(cp);
}

/**
 * `text` as the pieces a line may break between: runs of spaces, words, and
 * single CJK characters (with the kinsoku rules applied). They join back into
 * `text`.
 */
export function breakTokens(text: string): string[] {
  const atoms: string[] = [];
  let open: 'space' | 'word' | null = null;
  for (const ch of text) {
    if (ch === ' ') {
      if (open === 'space') atoms[atoms.length - 1] += ch;
      else atoms.push(ch);
      open = 'space';
    } else if (isCjkBreakable(ch.codePointAt(0)!)) {
      atoms.push(ch);
      open = null;
    } else {
      if (open === 'word') atoms[atoms.length - 1] += ch;
      else atoms.push(ch);
      open = 'word';
    }
  }

  // Two neighbouring pieces that aren't spaces meet only where CJK text does:
  // join them where a break there would break a kinsoku rule.
  const tokens: string[] = [];
  for (const atom of atoms) {
    const previous = tokens[tokens.length - 1];
    if (
      previous !== undefined &&
      previous[0] !== ' ' &&
      atom[0] !== ' ' &&
      (NO_LINE_START.has(atom.codePointAt(0)!) || NO_LINE_END.has(lastCodePoint(previous)))
    ) {
      tokens[tokens.length - 1] = previous + atom;
    } else {
      tokens.push(atom);
    }
  }
  return tokens;
}

/**
 * Split a string into character-bounded pieces that each fit within
 * `availableWidth`, using `measure(prefix)` to get the width of a candidate
 * prefix. Used as a fallback when a single token is wider than the line. A
 * piece never ends inside what a reader sees as one character: a character
 * outside the Basic Multilingual Plane (two UTF-16 units), an emoji with its
 * joiners and modifiers, or a letter with its accents stays whole.
 *
 * Exported for unit testing: the measure callback lets tests run without jsPDF.
 */
export function breakOversizedWord(
  text: string,
  availableWidth: number,
  measure: (s: string) => number,
): string[] {
  const chars = graphemes(text);
  if (chars.length === 0) return [];
  const pieces: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let lo = 1;
    let hi = chars.length - start;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const slice = chars.slice(start, start + mid).join('');
      if (measure(slice) <= availableWidth) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    pieces.push(chars.slice(start, start + best).join(''));
    start += best;
  }
  return pieces;
}

/**
 * Wrap one paragraph (no line breaks in it) at `maxWidth`: the lines, with
 * the spaces at each break dropped. Spaces opening the paragraph stay (a code
 * line's indentation). A piece wider than a line is broken by characters.
 */
export function wrapTokens(paragraph: string, maxWidth: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  let width = 0;
  for (const token of breakTokens(paragraph)) {
    const space = token[0] === ' ';
    if (space && line === '' && lines.length > 0) continue;
    const tokenWidth = measure(token);
    if (width + tokenWidth <= maxWidth) {
      line += token;
      width += tokenWidth;
      continue;
    }
    if (space) {
      lines.push(line);
      line = '';
      width = 0;
      continue;
    }
    if (line !== '') lines.push(line.trimEnd());
    if (tokenWidth > maxWidth) {
      const pieces = breakOversizedWord(token, maxWidth, measure);
      lines.push(...pieces.slice(0, -1));
      line = pieces[pieces.length - 1]!;
      width = measure(line);
    } else {
      line = token;
      width = tokenWidth;
    }
  }
  lines.push(line.trimEnd());
  return lines;
}
