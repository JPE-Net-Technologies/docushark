import { afterEach, describe, expect, it, vi } from 'vitest';
import { storageThatCanBeFull } from './storageFull';

describe('storage for an index, which can be full', () => {
  afterEach(() => vi.restoreAllMocks());

  const refuse = (error: unknown) => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw error; });

  it('leaves out a write that finds no room, and keeps what was there', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    storageThatCanBeFull.setItem('index', 'before');
    refuse(new DOMException('full', 'QuotaExceededError'));
    expect(() => storageThatCanBeFull.setItem('index', 'after')).not.toThrow();
    expect(storageThatCanBeFull.getItem('index')).toBe('before');
    storageThatCanBeFull.removeItem('index');
    expect(localStorage.getItem('index')).toBeNull();
  });

  it('passes on any other refusal', () => {
    refuse(new DOMException('not allowed', 'SecurityError'));
    expect(() => storageThatCanBeFull.setItem('index', 'after')).toThrow('not allowed');
  });
});
