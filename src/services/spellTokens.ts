/**
 * Which words in a run of text the built-in spell-checker judges (DSK-92).
 *
 * The dictionary (nspell) checks single words. It has no rule for breaking a
 * compound at its hyphens, so the checker used to underline "well-known" and
 * "end-to-end" whole although every part is a word. It also underlined plural
 * possessives ("users’"), and text that isn't prose at all: web addresses,
 * file names, identifiers, product names in mixed case.
 *
 * `findMisspellings` decides what to check and asks `isKnown` about each word,
 * so the rules here are pure and testable without the 550 KB dictionary.
 */

/** A misspelled word, by its offsets in the text it was found in. */
export interface SpellingError {
  /** The word as written in the text. */
  word: string;
  /** Offset of its first character. */
  from: number;
  /** Offset just past its last character. */
  to: number;
}

/**
 * A run of letters, with the apostrophes and hyphens inside words. Digits end a
 * run, so "21st" and "v2" leave only fragments shorter than `MIN_LENGTH`.
 */
const RUN_RE = /\p{L}[\p{L}\p{M}'’-]*/gu;

/** Trailing apostrophes and hyphens: "users’" (plural possessive), "pre-" in "pre- and post-war". */
const TRAILING_RE = /['’-]+$/u;

/** Words shorter than this aren't checked: "et", "al", "re", initials. */
const MIN_LENGTH = 3;

/**
 * Prefixes the dictionary doesn't know as words. They are accepted when a
 * hyphen follows them ("pre-release", "neo-classical"), and only then.
 */
export const HYPHEN_PREFIXES: ReadonlySet<string> = new Set([
  'agro', 'astro', 'centi', 'cyber', 'eco', 'electro', 'geo', 'giga', 'intra',
  'mis', 'milli', 'nano', 'neo', 'neuro', 'omni', 'peri', 'pico', 'pre', 'proto',
  'socio', 'tele', 'tera', 'thermo', 'tri',
]);

/**
 * A stretch of text between spaces that isn't prose: a web address, an email
 * address or handle, a path, a file or domain name ("App.tsx", "example.com"),
 * or an identifier ("snake_case"). Nothing in it is checked.
 */
const NON_PROSE_RE = /:\/\/|^www\.|@|[/\\]|\p{L}\.\p{L}|_/u;

/** An uppercase letter after the first: "iPhone", "macOS", "OAuth", "APIs". */
const INNER_CAPITAL_RE = /^.+\p{Lu}/u;

const ALL_CAPS_RE = /^\p{Lu}+$/u;

/** Whether a single word (no hyphens) is one the checker judges at all. */
function isCheckable(word: string): boolean {
  if (word.length < MIN_LENGTH) return false;
  // Acronyms ("NASA") and names written in mixed case ("DocuShark") aren't
  // dictionary words; checking them only adds noise.
  if (ALL_CAPS_RE.test(word)) return false;
  if (INNER_CAPITAL_RE.test(word)) return false;
  return true;
}

/** Offsets of the stretches of `text` between whitespace that look like prose. */
function proseSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const chunk = /\S+/gu;
  let m: RegExpExecArray | null;
  while ((m = chunk.exec(text)) !== null) {
    if (!NON_PROSE_RE.test(m[0])) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/**
 * The misspelled words in `text`, in order. `isKnown` is asked about each word
 * the rules leave, in its NFC form, so an accent typed as a separate mark
 * ("cafe" + U+0301) matches the dictionary's composed "café".
 */
export function findMisspellings(text: string, isKnown: (word: string) => boolean): SpellingError[] {
  const errors: SpellingError[] = [];
  const known = (word: string) => isKnown(word.normalize('NFC'));
  for (const [start, end] of proseSpans(text)) {
    const span = text.slice(start, end);
    RUN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RUN_RE.exec(span)) !== null) {
      const run = match[0].replace(TRAILING_RE, '');
      const runFrom = start + match.index;
      // A hyphen left hanging ("pre-" in "pre- and post-war") puts the last
      // part in a prefix's place too.
      const suspended = match[0].slice(run.length).includes('-');
      const parts = run.split('-');
      // A compound the dictionary knows whole is fine; otherwise each part
      // stands on its own, so only the misspelled part is underlined.
      if (parts.length > 1 && known(run)) continue;
      let offset = 0;
      parts.forEach((part, i) => {
        const from = runFrom + offset;
        offset += part.length + 1;
        if (!isCheckable(part)) return;
        const beforeHyphen = i < parts.length - 1 || suspended;
        if (beforeHyphen && HYPHEN_PREFIXES.has(part.toLowerCase())) return;
        if (!known(part)) errors.push({ word: part, from, to: from + part.length });
      });
    }
  }
  return errors;
}
