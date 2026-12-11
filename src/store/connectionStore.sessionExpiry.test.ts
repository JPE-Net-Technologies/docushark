/**
 * A session that lapses is told without any change to the store (DSK-94). A
 * selector that reads the clock keeps its answer until the store changes, and
 * nothing changes when a token lapses: the workspace's views stayed on screen
 * until some unrelated write, then vanished.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useConnectionStore, useRelaySessionUsable, useRerenderAt } from './connectionStore';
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

it('says so at expiry beyond the longest a timer waits', () => {
  const thirtyDays = 30 * 24 * 60 * 60_000;
  useConnectionStore.getState().setToken('x.e30.x', Date.now() + thirtyDays);
  const { result } = renderHook(() => useRelaySessionUsable());
  act(() => void vi.advanceTimersByTime(thirtyDays - 1_000));
  expect(result.current).toBe(true);
  act(() => void vi.advanceTimersByTime(2_000));
  expect(result.current).toBe(false);
});

it('says so at expiry when the clock was set back meanwhile', () => {
  useConnectionStore.getState().setToken('x.e30.x', Date.now() + 60_000);
  const { result } = renderHook(() => useRelaySessionUsable());
  // Set back 5 s: the timer fires when the clock reads 5 s before expiry.
  act(() => void vi.setSystemTime(Date.now() - 5_000));
  act(() => void vi.advanceTimersByTime(60_001));
  expect(result.current).toBe(true);
  act(() => void vi.advanceTimersByTime(5_001));
  expect(result.current).toBe(false);
});

it('renders once more for a time already past when its effect runs', () => {
  let renders = 0;
  const past = Date.now() - 1;
  renderHook(() => {
    renders += 1;
    useRerenderAt(past);
  });
  act(() => void vi.advanceTimersByTime(1_000));
  expect(renders).toBe(2);
});

it('waits for nothing when the time is not a number', () => {
  // An expiry the server didn't send comes through as NaN: it never passes.
  let renders = 0;
  renderHook(() => {
    renders += 1;
    useRerenderAt(Number.NaN);
  });
  act(() => void vi.advanceTimersByTime(1_000));
  expect(renders).toBe(1);
});
