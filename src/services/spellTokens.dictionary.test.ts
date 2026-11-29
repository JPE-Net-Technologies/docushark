/**
 * The word rules against the dictionary the app ships (DSK-92): the base
 * dictionary plus `en-supplement.txt`, loaded the way SpellcheckService loads
 * them. Before DSK-92 every hyphenated compound below was underlined whole,
 * and so were plural possessives and about a third of the technical and
 * research terms.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import nspell from 'nspell';
import { findMisspellings } from './spellTokens';

const DIR = join(__dirname, '../../public/dictionaries/en');

let check: (text: string) => string[];

beforeAll(() => {
  const sp = nspell(readFileSync(join(DIR, 'en.aff'), 'utf8'), readFileSync(join(DIR, 'en.dic'), 'utf8'));
  sp.personal(readFileSync(join(DIR, 'en-supplement.txt'), 'utf8'));
  check = (text) => findMisspellings(text, (w) => sp.correct(w)).map((e) => e.word);
});

describe('the shipped dictionary', () => {
  it('accepts hyphenated compounds', () => {
    expect(
      check(
        'A well-known, state-of-the-art, open-source and end-to-end follow-up: real-time, long-term, ' +
          'high-level, built-in, sign-in, opt-in, drop-down, pre-release, multi-user, self-hosted, ' +
          'co-founder, non-trivial, peer-reviewed meta-analysis.',
      ),
    ).toEqual([]);
  });

  it('accepts possessives and contractions with either apostrophe', () => {
    expect(check("The users’ files, the users' files, James’s notes; we’ve, they’re, don't.")).toEqual([]);
  });

  it('knows common technical terms', () => {
    expect(
      check(
        'The frontend and backend share a codebase, a changelog and middleware. Each microservice has ' +
          'an endpoint, a webhook and a config; the tooltip and dropdown come from the toolchain. ' +
          'Onboarding covers the namespace, localhost, cybersecurity and observability. We decrypted ' +
          'the webhooks, minified the stylesheet and deserialized the subdirectories.',
      ),
    ).toEqual([]);
  });

  it('knows research terms, Latin and accented loanwords', () => {
    expect(
      check(
        'Smith et al. found heteroscedasticity in the pharmacokinetics data, inter alia; prima facie, ' +
          'the amicus brief and habeas corpus petition were bona fide. A naïve résumé at the café, ' +
          'vis-à-vis the façade.',
      ),
    ).toEqual([]);
  });

  it('still finds misspellings, including the new words misspelled', () => {
    expect(check('Teh frontned webhok has a midleware recieve.')).toEqual([
      'Teh',
      'frontned',
      'webhok',
      'midleware',
      'recieve',
    ]);
  });
});
