/**
 * useVisualViewportBox pins a full-screen overlay to the part of the screen an
 * on-screen keyboard leaves visible, and lets go when the keyboard closes
 * (DSK-206).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useVisualViewportBox } from './useVisualViewportBox';
import { installFakeVisualViewport, removeFakeVisualViewport } from '../../test/fakeVisualViewport';

afterEach(() => removeFakeVisualViewport());

describe('useVisualViewportBox', () => {
  it('leaves the overlay alone where there is no visual viewport', () => {
    const { result } = renderHook(() => useVisualViewportBox());
    expect(result.current).toBeUndefined();
  });

  it('leaves the overlay alone while the whole screen is visible', () => {
    installFakeVisualViewport();
    const { result } = renderHook(() => useVisualViewportBox());
    expect(result.current).toBeUndefined();
  });

  it('fits the overlay to what a keyboard leaves visible, and lets go when it closes', () => {
    const vv = installFakeVisualViewport();
    const { result } = renderHook(() => useVisualViewportBox());

    act(() => vv.update({ height: window.innerHeight - 320 }));
    expect(result.current).toEqual({
      top: 0,
      left: 0,
      width: window.innerWidth,
      height: window.innerHeight - 320,
      right: 'auto',
      bottom: 'auto',
    });

    act(() => vv.update({ height: window.innerHeight }));
    expect(result.current).toBeUndefined();
  });

  it('follows the visible area down when the browser scrolls it to the focused field', () => {
    const vv = installFakeVisualViewport();
    const { result } = renderHook(() => useVisualViewportBox());

    act(() => vv.update({ offsetTop: 120, height: 400 }));
    expect(result.current).toMatchObject({ top: 120, height: 400 });

    act(() => {
      vv.offsetTop = 60;
      vv.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toMatchObject({ top: 60, height: 400 });
  });

  it('stops listening when the overlay closes', () => {
    const vv = installFakeVisualViewport();
    const remove = vi.spyOn(vv, 'removeEventListener');
    const { unmount } = renderHook(() => useVisualViewportBox());
    unmount();
    expect(remove.mock.calls.map(([type]) => type).sort()).toEqual(['resize', 'scroll']);
  });
});
