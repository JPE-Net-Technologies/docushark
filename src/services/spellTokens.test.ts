/**
 * The spell-checker's word rules (DSK-92), with a stand-in dictionary. The
 * real dictionary's judgement on the same cases is in
 * `spellTokens.dictionary.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { findMisspellings } from './spellTokens';

const KNOWN = new Set([
  'well', 'known', 'state', 'the', 'art', 'end', 'users', 'release', 'post', 'war', 'and', 'don’t',
  'café', 'see', 'at', 'for', 'details', 'open', 'source', 'classical', 'is', 'our', 'x-ray',
  'fact', 'brown', 'fox',
]);
const isKnown = (w: string) => KNOWN.has(w.toLowerCase());
const words = (text: string) => findMisspellings(text, isKnown).map((e) => e.word);

describe('findMisspellings', () => {
  it('checks a hyphenated compound part by part', () => {
    expect(words('well-known state-of-the-art end-to-end')).toEqual([]);
    // Only the misspelled part is reported, at its own offsets.
    const [err] = findMisspellings('a wel-known fact', isKnown);
    expect(err).toEqual({ word: 'wel', from: 2, to: 5 });
  });

  it('accepts a compound the dictionary knows whole', () => {
    expect(words('an x-ray')).toEqual([]);
  });

  it('accepts a known prefix only before a hyphen', () => {
    expect(words('pre-release neo-classical')).toEqual([]);
    expect(words('the pre')).toEqual(['pre']);
    // A hanging hyphen keeps the prefix's place: "pre- and post-war".
    expect(words('pre- and post-war')).toEqual([]);
  });

  it('checks a plural possessive without its apostrophe', () => {
    expect(words('the users’ release')).toEqual([]);
    expect(words("the users' release")).toEqual([]);
    expect(words('the usres’ release')).toEqual(['usres']);
  });

  it('keeps apostrophes inside a word', () => {
    expect(words('don’t')).toEqual([]);
  });

  it('skips web addresses, email addresses, paths, file names and identifiers', () => {
    expect(
      words('see https://exampel.com/wrod or wwwx@exampel.org, src/wrod/App.tsx, exampel.com, snake_wrod'),
    ).toEqual([]);
    // The prose around them is still checked.
    expect(words('see exampel.com for detials')).toEqual(['detials']);
  });

  it('skips acronyms and words in mixed case', () => {
    expect(words('NASA iPhone macOS OAuth APIs DocuShark')).toEqual([]);
  });

  it('checks a capitalised word', () => {
    expect(words('Teh release')).toEqual(['Teh']);
  });

  it('skips words shorter than three letters and fragments beside digits', () => {
    expect(words('et al. v2 21st 3D')).toEqual([]);
  });

  it('asks about a decomposed accent in its composed form', () => {
    const decomposed = 'café';
    expect(words(`our ${decomposed}`)).toEqual([]);
    const [err] = findMisspellings(`our ${decomposed}x`, isKnown);
    // Offsets stay in the text as written.
    expect(err).toMatchObject({ from: 4, to: 4 + `${decomposed}x`.length });
  });

  it('reports every misspelling in order', () => {
    expect(words('Teh qick brown fox is open-sorce')).toEqual(['Teh', 'qick', 'sorce']);
  });
});
