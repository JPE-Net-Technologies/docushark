import { describe, it, expect } from 'vitest';
import { stampCollectionMembership } from './collectionMembership';
import type { DiagramDocument } from '../types/Document';

function doc(extra: Partial<DiagramDocument> = {}): DiagramDocument {
  return { id: 'd1', name: 'Doc', ...extra } as DiagramDocument;
}

describe('stampCollectionMembership (JP-159 clobber guard)', () => {
  it('stamps collectionId when the doc is assigned', () => {
    const out = stampCollectionMembership(doc(), 'c1');
    expect(out.collectionId).toBe('c1');
  });

  it('overrides a stale body collectionId with the one it is in', () => {
    const out = stampCollectionMembership(doc({ collectionId: 'old' }), 'c2');
    expect(out.collectionId).toBe('c2');
  });

  it('returns the same object when already matching (no needless clone)', () => {
    const d = doc({ collectionId: 'c1' });
    expect(stampCollectionMembership(d, 'c1')).toBe(d);
    const loose = doc();
    expect(stampCollectionMembership(loose, null)).toBe(loose);
  });

  it('strips a stale membership when it is in none (honours unassign)', () => {
    const out = stampCollectionMembership(doc({ collectionId: 'c1' }), null);
    expect('collectionId' in out).toBe(false);
  });

  it('keeps the body’s when this device can’t tell (before the first read, or after leaving its workspace)', () => {
    const d = doc({ collectionId: 'c1' });
    expect(stampCollectionMembership(d, undefined)).toBe(d);
  });
});
