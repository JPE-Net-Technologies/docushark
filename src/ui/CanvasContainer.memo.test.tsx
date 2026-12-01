/**
 * The canvas re-renders on its own store subscriptions, never just because
 * App did (DSK-32). App re-renders for reasons of its own, and every prop it
 * passes the canvas is stable, so a memo boundary keeps the canvas out of it.
 */
import { it, expect } from 'vitest';
import { CanvasContainer } from './CanvasContainer';

it('is memoized', () => {
  expect((CanvasContainer as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
});
