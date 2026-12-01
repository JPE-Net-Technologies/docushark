import { it, expect } from 'vitest';
import { recordableName } from './recordableName';

it('records a real name, and never an account id or nothing', () => {
  expect(recordableName({ id: 'user-1', displayName: 'Ada Lovelace' })).toBe('Ada Lovelace');
  expect(recordableName({ id: 'user-1', displayName: 'user-1' })).toBeUndefined();
  expect(recordableName({ id: 'user-1', displayName: '' })).toBeUndefined();
  expect(recordableName(null)).toBeUndefined();
  expect(recordableName(undefined)).toBeUndefined();
});
