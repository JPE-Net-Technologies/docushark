/** The short descriptions of a reference used by the picker, hover card and manager. */
import { describe, expect, it } from 'vitest';
import { referencePreview, referenceShortLabel } from './preview';
import type { CSLItem } from '../../types/Citation';

const full: CSLItem = {
  id: 'smith2020',
  type: 'book',
  title: 'On Things',
  author: [{ family: 'Smith', given: 'Jane' }],
  issued: { 'date-parts': [[2020]] },
};
const { issued: _year, ...noYear } = full;
const { author: _author, ...noAuthor } = full;

describe('referencePreview', () => {
  it('reads Author (year). Title, dropping what is missing', () => {
    expect(referencePreview(full)).toBe('Smith (2020). On Things');
    expect(referencePreview(noYear)).toBe('Smith. On Things');
    expect(referencePreview({ ...full, author: [{ literal: 'WHO' }] })).toBe('WHO (2020). On Things');
    expect(referencePreview(noAuthor)).toBe('On Things');
    expect(referencePreview({ id: 'x1', type: 'book' })).toBe('x1');
  });
});

describe('referenceShortLabel', () => {
  it('reads Author (year), or the title, or the id', () => {
    expect(referenceShortLabel(full)).toBe('Smith (2020)');
    expect(referenceShortLabel(noYear)).toBe('Smith');
    expect(referenceShortLabel(noAuthor)).toBe('On Things');
    expect(referenceShortLabel({ id: 'x1', type: 'book' })).toBe('x1');
  });
});
