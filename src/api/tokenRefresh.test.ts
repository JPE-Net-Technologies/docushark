import { describe, it, expect, beforeEach, vi } from 'vitest';
import { attemptTokenRefresh, registerTokenRefresher, __resetForTests, attemptTokenRefreshOutcome, beginSessionChange } from './tokenRefresh';
import { useConnectionStore } from '../store/connectionStore';

beforeEach(() => {
  __resetForTests();
  useConnectionStore.getState().setToken(null, null);
});

describe('attemptTokenRefresh', () => {
  it('resolves false with no refresher registered, leaving the token untouched', async () => {
    expect(await attemptTokenRefresh()).toBe(false);
    expect(useConnectionStore.getState().token).toBeNull();
  });

  it('commits the refreshed token and resolves true', async () => {
    registerTokenRefresher(async () => ({ token: 'FRESH', expiresAt: 12345 }));
    expect(await attemptTokenRefresh()).toBe(true);
    expect(useConnectionStore.getState().token).toBe('FRESH');
    expect(useConnectionStore.getState().tokenExpiresAt).toBe(12345);
  });

  it('coalesces concurrent callers into a single refresher invocation', async () => {
    const refresher = vi.fn(async () => ({ token: 'X', expiresAt: null }));
    registerTokenRefresher(refresher);
    const results = await Promise.all([attemptTokenRefresh(), attemptTokenRefresh()]);
    expect(results).toEqual([true, true]);
    expect(refresher).toHaveBeenCalledTimes(1);
  });

  it('resolves false when the refresher throws, leaving the token untouched', async () => {
    registerTokenRefresher(async () => {
      throw new Error('network down');
    });
    expect(await attemptTokenRefresh()).toBe(false);
    expect(useConnectionStore.getState().token).toBeNull();
  });

  it.each([
    ['signed out', null, true],
    ['in another workspace', 'OTHER', true],
  ])('drops a renewal that comes back to someone %s, quietly (DSK-320)', async (_, token, usable) => {
    useConnectionStore.getState().setToken('OLD', null);
    registerTokenRefresher(async () => {
      useConnectionStore.getState().setToken(token, null);
      return { token: 'RENEWED', expiresAt: null };
    });
    expect(await attemptTokenRefresh()).toBe(usable);
    expect(useConnectionStore.getState().token).toBe(token);
  });

  it.each([
    ['renewed', 'OLD', 'renewed'],
    ['overtaken by a switch in this tab', 'OTHER', 'superseded'],
    ['overtaken by a sign-out in this tab', null, 'superseded'],
  ])('says how an attempt ended: %s', async (_, after, outcome) => {
    useConnectionStore.getState().setToken('OLD', null);
    registerTokenRefresher(async () => {
      if (after !== 'OLD') useConnectionStore.getState().setToken(after, null);
      return { token: 'RENEWED', expiresAt: null };
    });
    expect(await attemptTokenRefreshOutcome()).toBe(outcome);
  });

  it('a sign-in that has begun but not set its token yet overtakes a renewal (DSK-320)', async () => {
    useConnectionStore.getState().setToken('OLD', null);
    registerTokenRefresher(async () => {
      beginSessionChange(); // the sign-in is saving its session; its token comes next
      return { token: 'RENEWED', expiresAt: null };
    });
    expect(await attemptTokenRefreshOutcome()).toBe('superseded');
    expect(useConnectionStore.getState().token).toBe('OLD');
  });

  it.each([
    ['answers nothing', async () => null],
    ['throws', async () => {
      throw new Error('offline');
    }],
  ])('a renewal that %s after this tab signed out is overtaken, not failed (DSK-320)', async (_, answer) => {
    // Callers treat a failure as an expired session ("Session expired", or a
    // sign-out of the new session); a change in this tab dealt with it already.
    useConnectionStore.getState().setToken('OLD', null);
    registerTokenRefresher(async () => {
      useConnectionStore.getState().setToken(null, null);
      return answer();
    });
    expect(await attemptTokenRefreshOutcome()).toBe('superseded');
  });

  it('starts no renewal while a sign-in or switch is under way (DSK-320)', async () => {
    useConnectionStore.getState().setToken('OLD', null);
    const refresher = vi.fn(async () => ({ token: 'RENEWED', expiresAt: null }));
    registerTokenRefresher(refresher);
    const end = beginSessionChange();
    expect(await attemptTokenRefreshOutcome()).toBe('superseded');
    expect(refresher).not.toHaveBeenCalled();
    end();
    end(); // ending twice doesn't end a later change
    const later = beginSessionChange();
    expect(await attemptTokenRefreshOutcome()).toBe('superseded');
    later();
    expect(await attemptTokenRefreshOutcome()).toBe('renewed');
    expect(refresher).toHaveBeenCalledTimes(1);
  });

  it("a caller on a new session doesn't join the previous session's renewal (DSK-320)", async () => {
    const answers: Array<(value: { token: string; expiresAt: null }) => void> = [];
    const refresher = vi.fn(() => new Promise<{ token: string; expiresAt: null }>((resolve) => answers.push(resolve)));
    registerTokenRefresher(refresher);
    useConnectionStore.getState().setToken('OLD', null);
    const previous = attemptTokenRefreshOutcome();
    useConnectionStore.getState().setToken('NEW', null); // a sign-in completed meanwhile
    const current = attemptTokenRefreshOutcome();
    expect(refresher).toHaveBeenCalledTimes(2);

    answers[0]!({ token: 'OLD-RENEWED', expiresAt: null });
    expect(await previous).toBe('superseded');
    // The previous renewal settling leaves the current one shared.
    const joined = attemptTokenRefreshOutcome();
    expect(refresher).toHaveBeenCalledTimes(2);
    answers[1]!({ token: 'NEW-RENEWED', expiresAt: null });
    expect(await current).toBe('renewed');
    expect(await joined).toBe('renewed');
    expect(useConnectionStore.getState().token).toBe('NEW-RENEWED');
  });

  it('an end from before a reset leaves later changes open (DSK-320)', async () => {
    const stale = beginSessionChange();
    __resetForTests();
    stale();
    const refresher = vi.fn(async () => ({ token: 'RENEWED', expiresAt: null }));
    registerTokenRefresher(refresher);
    useConnectionStore.getState().setToken('OLD', null);
    const end = beginSessionChange();
    stale();
    expect(await attemptTokenRefreshOutcome()).toBe('superseded');
    end();
    expect(await attemptTokenRefreshOutcome()).toBe('renewed');
  });

  it('runs a fresh attempt after the previous one settles', async () => {
    const refresher = vi.fn(async () => ({ token: 'Y', expiresAt: null }));
    registerTokenRefresher(refresher);
    await attemptTokenRefresh();
    await attemptTokenRefresh();
    expect(refresher).toHaveBeenCalledTimes(2);
  });
});
