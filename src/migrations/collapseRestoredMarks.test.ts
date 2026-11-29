/** A restored copy is marked "(Restored)" once, however often it's restored (DSK-272). */
import { describe, expect, it } from 'vitest';
import { collapseRestoredMarks } from './documentMigrations';

describe('collapseRestoredMarks', () => {
  it('collapses repeated marks to one', () => {
    expect(collapseRestoredMarks('Plan (Restored) (Restored)')).toBe('Plan (Restored)');
    expect(collapseRestoredMarks('Plan (Restored)(Restored) ')).toBe('Plan (Restored)');
  });

  it('leaves a single mark, an unmarked name, and a mark inside the name alone', () => {
    expect(collapseRestoredMarks('Plan (Restored)')).toBe('Plan (Restored)');
    expect(collapseRestoredMarks('Plan')).toBe('Plan');
    expect(collapseRestoredMarks('(Restored) notes')).toBe('(Restored) notes');
  });

  it('keeps a name that is only a mark', () => {
    expect(collapseRestoredMarks('(Restored)')).toBe('(Restored)');
  });
});
