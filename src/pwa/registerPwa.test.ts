/**
 * Where the PWA repairs its precache (DSK-297): a release window can leave a
 * page cached under a script's URL, so the repair runs after start-up, when a
 * new version is ready, before the update's reload, and before the reload that
 * recovers a failed lazy chunk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  options: null as null | { onNeedRefresh?: () => void },
  updateSW: vi.fn(async () => {}),
  repair: vi.fn(async () => 0),
}));
vi.mock('virtual:pwa-register', () => ({
  registerSW: (options: { onNeedRefresh?: () => void }) => {
    hooks.options = options;
    return hooks.updateSW;
  },
}));
vi.mock('./precacheRepair', () => ({ dropPagesCachedAsCode: hooks.repair }));

import { registerPwa } from './registerPwa';
import { useNotificationStore } from '../store/notificationStore';

describe('registerPwa repairs the precache (DSK-297)', () => {
  const reload = vi.fn();
  const realLocation = window.location;

  beforeEach(() => {
    vi.useFakeTimers();
    hooks.repair.mockClear();
    hooks.updateSW.mockClear();
    reload.mockClear();
    sessionStorage.clear();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  });

  it('after start-up, out of the way of boot', async () => {
    registerPwa();
    expect(hooks.repair).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hooks.repair).toHaveBeenCalledTimes(1);
  });

  it('when a new version is ready, and again before its reload', async () => {
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    registerPwa();
    hooks.options!.onNeedRefresh!();
    expect(hooks.repair).toHaveBeenCalledTimes(1);
    const options = info.mock.calls[info.mock.calls.length - 1]![1] as { onAction: () => void };
    let finish!: (n: number) => void;
    hooks.repair.mockImplementationOnce(() => new Promise<number>((resolve) => (finish = resolve)));
    options.onAction();
    // The new version waits for the repair.
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.updateSW).not.toHaveBeenCalled();
    finish(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.updateSW).toHaveBeenCalledWith(true);
    info.mockRestore();
  });

  it('never holds a reload more than 3 seconds for the repair', async () => {
    const info = vi.spyOn(useNotificationStore.getState(), 'info');
    registerPwa();
    hooks.options!.onNeedRefresh!();
    const options = info.mock.calls[info.mock.calls.length - 1]![1] as { onAction: () => void };
    hooks.repair.mockImplementationOnce(() => new Promise<number>(() => {}));
    options.onAction();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(hooks.updateSW).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hooks.updateSW).toHaveBeenCalledWith(true);
    info.mockRestore();
  });

  it('before the reload that recovers a failed lazy chunk', async () => {
    registerPwa();
    let finish!: (n: number) => void;
    hooks.repair.mockImplementationOnce(() => new Promise<number>((resolve) => (finish = resolve)));
    window.dispatchEvent(new Event('vite:preloadError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.repair).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    finish(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
