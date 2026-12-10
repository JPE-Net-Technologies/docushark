/**
 * A session that lapses is told without any change to the store (DSK-94). A
 * selector that reads the clock keeps its answer until the store changes, and
 * nothing changes when a token lapses: the workspace's views stayed on screen
 * until some unrelated write, then vanished.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useConnectionStore, useRelaySessionUsable } from './connectionStore';
import { useIsCloudSignedIn, useRelayDocumentStore } from './relayDocumentStore';

beforeEach(() => {
  vi.useFakeTimers();
  useConnectionStore.getState().reset();
});

afterEach(() => {
  vi.useRealTimers();
});

it('says a usable session is over once its token lapses', () => {
  useConnectionStore.getState().setToken('x.e30.x', Date.now() + 60_000);
  const { result } = renderHook(() => useRelaySessionUsable());
  expect(result.current).toBe(true);
  act(() => void vi.advanceTimersByTime(59_000));
  expect(result.current).toBe(true);
  act(() => void vi.advanceTimersByTime(1_001));
  expect(result.current).toBe(false);
});

it('says the same of a signed-in workspace', () => {
  useConnectionStore.getState().setToken('x.e30.x', Date.now() + 60_000);
  useRelayDocumentStore.setState({ authenticated: true });
  const { result } = renderHook(() => useIsCloudSignedIn());
  expect(result.current).toBe(true);
  act(() => void vi.advanceTimersByTime(60_001));
  expect(result.current).toBe(false);
});

it('keeps a token without an expiry usable', () => {
  useConnectionStore.getState().setToken('x.e30.x', null);
  const { result } = renderHook(() => useRelaySessionUsable());
  act(() => void vi.advanceTimersByTime(10 * 60 * 60_000));
  expect(result.current).toBe(true);
});
