/**
 * How the command palette matches what you type.
 *
 * A query matches a name when the name contains it, or has its letters in
 * order (`fuzzyMatch`). A query of several words also matches when every word
 * matches on its own, in any order: "radial layout" finds "Auto-layout
 * selection (radial)", which the whole query, spelled letter by letter, never
 * reaches. A whole-query match ranks a point above a word-by-word one, so
 * typing a name exactly still puts it first.
 *
 * The letters that matched in the name come back as ranges, so the palette can
 * draw them bold.
 */

import { fuzzyMatch } from '../../engine/CommandRegistry';

/** How well a result matched: 2 when its text contains the query (or each word), 1 for letters in order. */
export type MatchStrength = 1 | 2;

/** A run of matched characters in the name: `[start, end)`. */
export type MatchRange = readonly [start: number, end: number];

export interface PaletteMatch {
  strength: MatchStrength;
  /** `fuzzyMatch`'s score, for the order within a run. */
  score: number;
  /** The matched characters in the name (the first text), sorted and merged. */
  highlights: readonly MatchRange[];
}

/**
 * Match `query` against a result's texts. The first text is the name shown on
 * the row; any others (a command's category) count for matching only, so their
 * letters are never highlighted. Null when the query doesn't match.
 */
export function matchTexts(query: string, texts: readonly string[]): PaletteMatch | null {
  const q = query.trim().toLowerCase();
  if (q === '' || texts.length === 0) return null;

  const whole = matchPiece(q, texts);
  if (whole) return whole;

  const words = q.split(/\s+/);
  if (words.length < 2) return null;
  const pieces: PaletteMatch[] = [];
  for (const word of words) {
    // A word of one or two letters is in nearly every name as letters in
    // order, so it must appear as written to count.
    const piece = matchPiece(word, texts, word.length <= 2);
    if (!piece) return null;
    pieces.push(piece);
  }
  return {
    strength: Math.min(...pieces.map((p) => p.strength)) as MatchStrength,
    score: Math.min(...pieces.map((p) => p.score)) - 1,
    highlights: mergeRanges(pieces.flatMap((p) => p.highlights)),
  };
}

/** One query, or one word of it, against the texts: the best of them counts. */
function matchPiece(piece: string, texts: readonly string[], containsOnly = false): PaletteMatch | null {
  let strength: MatchStrength | 0 = 0;
  let score = 0;
  let nameStrength: MatchStrength | 0 = 0;
  let nameRanges: MatchRange[] = [];
  texts.forEach((text, i) => {
    const m = fuzzyMatch(piece, text);
    if (!m.match) return;
    const lower = text.toLowerCase();
    const at = lower.indexOf(piece);
    if (containsOnly && at < 0) return;
    const s: MatchStrength = at >= 0 ? 2 : 1;
    strength = Math.max(strength, s) as MatchStrength;
    score = Math.max(score, m.score);
    if (i === 0) {
      nameStrength = s;
      // Lower-casing can change a string's length (a few non-Latin letters do);
      // then indexes into the lower-cased text don't fit the name, so no bold.
      if (lower.length === text.length) {
        nameRanges = at >= 0 ? [[at, at + piece.length]] : subsequenceRanges(piece, lower);
      }
    }
  });
  if (strength === 0) return null;
  // Bold the name only when the name is where the best match is: letters that
  // happen to be in order there mean nothing when the category contains the query.
  return { strength, score, highlights: nameStrength === strength ? nameRanges : [] };
}

/** Where `fuzzyMatch`'s letters-in-order fallback finds each letter, as runs. */
function subsequenceRanges(piece: string, lowerText: string): MatchRange[] {
  const ranges: Array<[number, number]> = [];
  let qi = 0;
  for (let ti = 0; ti < lowerText.length && qi < piece.length; ti++) {
    if (lowerText[ti] !== piece[qi]) continue;
    qi++;
    // A matched space is real but shows nothing in bold.
    if (/\s/.test(lowerText[ti]!)) continue;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === ti) last[1] = ti + 1;
    else ranges.push([ti, ti + 1]);
  }
  return ranges;
}

/** Sort ranges and join the ones that touch or overlap. */
function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
