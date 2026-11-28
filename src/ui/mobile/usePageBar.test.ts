/**
 * When the page bar stands in for the tab rows (DSK-261): Relaxed, wherever
 * the panes are laid out narrow, a phone either way up included.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { usePageBar } from './usePageBar';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

const setWindow = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
};

afterEach(() => {
  setWindow(1024, 768);
  useUIPreferencesStore.getState().setDefaultLayout('relaxed');
});

const shown = () => renderHook(() => usePageBar()).result.current;

describe('usePageBar', () => {
  it('shows on a phone standing up or on its side, in Relaxed', () => {
    useUIPreferencesStore.getState().setDefaultLayout('relaxed');
    setWindow(375, 812);
    expect(shown()).toBe(true);
    setWindow(844, 390);
    expect(shown()).toBe(true);
  });

  it('stays away from a roomy window, and from the other layouts', () => {
    useUIPreferencesStore.getState().setDefaultLayout('relaxed');
    setWindow(1280, 800);
    expect(shown()).toBe(false);
    useUIPreferencesStore.getState().setDefaultLayout('power');
    setWindow(375, 812);
    expect(shown()).toBe(false);
  });
});
