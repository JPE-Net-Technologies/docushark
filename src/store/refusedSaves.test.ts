import { beforeEach, describe, expect, it } from 'vitest';
import { REFUSED_SAVES_KEY, forgetRefusedSave, holdsRefusedSave, withRefusedSave } from './refusedSaves';

beforeEach(() => localStorage.clear());

describe('refused-save marks (DSK-315)', () => {
  it('unreadable marks keep every copy, and a new refusal doesn’t write over them', () => {
    localStorage.setItem(REFUSED_SAVES_KEY, '{not json');
    expect(holdsRefusedSave('any')).toBe(true);
    // Writing one mark would let the copies the unreadable ones kept go.
    expect(withRefusedSave('doc-a', 5)).toBeNull();
  });

  it('a save that went through clears the mark at the same time, not an older one', () => {
    localStorage.setItem(REFUSED_SAVES_KEY, JSON.stringify({ 'doc-a': 5, 'doc-b': 5 }));
    forgetRefusedSave('doc-a', 5);
    forgetRefusedSave('doc-b', 4);
    expect(JSON.parse(localStorage.getItem(REFUSED_SAVES_KEY)!)).toEqual({ 'doc-b': 5 });
  });
});
