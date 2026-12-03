/**
 * Onboarding hints (DSK-22): one at a time, never again once dismissed, all
 * off with "Don't show hints" or in Settings; and when each one shows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useHintStore, type HintId } from '../../store/hintStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { HintToast } from './HintToast';
import { HINTS } from './registry';
import { CONTROLS_HINT_DELAY_MS, PALETTE_HINT_DELAY_MS, useHintTriggers } from './useHintTriggers';
import { FlyoutPanel } from '../layout/FlyoutPanel';
import { GeneralSettings } from '../settings/GeneralSettings';
import { device } from '../../platform/device';

// Reset settings asks first; the person says yes.
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: vi.fn(() => Promise.resolve(true)) }));

const state = () => useHintStore.getState();

function Triggers() {
  useHintTriggers();
  return null;
}

beforeEach(() => {
  localStorage.clear();
  useHintStore.setState({ dismissed: [], hintsDisabled: false, current: null });
  useUIPreferencesStore.getState().reset();
  useSessionStore.getState().clearSelection();
  useSessionStore.getState().setRelaxedFocus('write');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the hint store', () => {
  it('shows one hint at a time', () => {
    state().showHint('controls-intro');
    state().showHint('style-profiles');
    expect(state().current).toBe('controls-intro');
  });

  it('never shows a dismissed hint again, until the dismissed ones are reset', () => {
    state().showHint('controls-intro');
    state().dismiss('controls-intro');
    expect(state().current).toBeNull();
    state().showHint('controls-intro');
    expect(state().current).toBeNull();
    state().resetDismissed();
    state().showHint('controls-intro');
    expect(state().current).toBe('controls-intro');
  });

  it("shows none once they're turned off, and shows them again once turned on", () => {
    state().showHint('controls-intro');
    state().disableAll();
    expect(state().current).toBeNull();
    state().showHint('style-profiles');
    expect(state().current).toBeNull();
    state().setHintsDisabled(false);
    state().showHint('style-profiles');
    expect(state().current).toBe('style-profiles');
  });

  it('keeps what was dismissed and the switch on this device, not the hint showing', () => {
    state().dismiss('flyout-panels');
    state().showHint('controls-intro');
    state().disableAll();
    expect(JSON.parse(localStorage.getItem('docushark-hints')!).state).toEqual({ dismissed: ['flyout-panels'], hintsDisabled: true });
  });
});

describe('the hint card', () => {
  it("shows the hint's words; Got it dismisses it for good", () => {
    render(<HintToast />);
    act(() => state().showHint('command-palette'));
    expect(screen.getByText(HINTS['command-palette'].title)).not.toBeNull();
    expect(screen.getByText(HINTS['command-palette'].message())).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(state().dismissed).toEqual(['command-palette']);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it("Don't show hints turns them all off; the close button dismisses", () => {
    render(<HintToast />);
    act(() => state().showHint('controls-intro'));
    fireEvent.click(screen.getByRole('button', { name: "Don't show hints" }));
    expect(state().hintsDisabled).toBe(true);
    act(() => state().setHintsDisabled(false));
    act(() => state().showHint('style-profiles'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss hint' }));
    expect(state().dismissed).toEqual(['style-profiles']);
  });

  it('says how to get around in the words this platform uses, and points to ?', () => {
    const text = HINTS['controls-intro'].message();
    expect(text).toMatch(/(Ctrl\+Scroll|⌘Scroll) to zoom/);
    expect(text).toContain('Press ? for every shortcut');
  });
});

describe('when hints show', () => {
  it('the canvas controls, after the canvas has been on screen a moment', () => {
    vi.useFakeTimers();
    render(<Triggers />);
    // Writing only: the canvas isn't on screen.
    act(() => void vi.advanceTimersByTime(CONTROLS_HINT_DELAY_MS * 2));
    expect(state().current).toBeNull();
    act(() => useSessionStore.getState().setRelaxedFocus('diagram'));
    act(() => void vi.advanceTimersByTime(CONTROLS_HINT_DELAY_MS - 1));
    expect(state().current).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(state().current).toBe<HintId>('controls-intro');
  });

  it('the command palette after five minutes, unless it was opened', () => {
    vi.useFakeTimers();
    const { unmount } = render(<Triggers />);
    act(() => void vi.advanceTimersByTime(PALETTE_HINT_DELAY_MS));
    expect(state().current).toBe<HintId>('command-palette');
    unmount();
    useHintStore.setState({ dismissed: [], current: null });
    render(<Triggers />);
    act(() => void window.dispatchEvent(new CustomEvent('docushark:toggle-command-palette')));
    expect(state().dismissed).toContain('command-palette');
    act(() => void vi.advanceTimersByTime(PALETTE_HINT_DELAY_MS));
    expect(state().current).toBeNull();
  });

  it("not the mouse and keyboard ones on a touch screen; the others still", () => {
    vi.useFakeTimers();
    const touch = vi.spyOn(device, 'isTouch').mockReturnValue(true);
    render(<Triggers />);
    act(() => useSessionStore.getState().setRelaxedFocus('diagram'));
    act(() => void vi.advanceTimersByTime(PALETTE_HINT_DELAY_MS));
    expect(state().current).toBeNull();
    act(() => useSessionStore.getState().select(['a']));
    expect(state().current).toBe<HintId>('style-profiles');
    touch.mockRestore();
  });

  it('style profiles at the first selection', () => {
    render(<Triggers />);
    expect(state().current).toBeNull();
    act(() => useSessionStore.getState().select(['a']));
    expect(state().current).toBe<HintId>('style-profiles');
  });

  it("the panels' rails, the first time one shows", () => {
    render(
      <FlyoutPanel panelId="properties" label="Properties" icon={<span>P</span>} side="right" showRail={false}>
        <div />
      </FlyoutPanel>,
    );
    expect(state().current).toBeNull();
    cleanup();
    render(
      <FlyoutPanel panelId="properties" label="Properties" icon={<span>P</span>} side="right">
        <div />
      </FlyoutPanel>,
    );
    expect(state().current).toBe<HintId>('flyout-panels');
  });
});

describe('hints in Settings', () => {
  it('turns them off and on, and shows the dismissed ones again', () => {
    useHintStore.setState({ dismissed: ['controls-intro', 'style-profiles'] });
    render(<GeneralSettings />);
    fireEvent.click(screen.getByRole('switch', { name: /Onboarding hints/ }));
    expect(state().hintsDisabled).toBe(true);
    fireEvent.click(screen.getByRole('switch', { name: /Onboarding hints/ }));
    expect(state().hintsDisabled).toBe(false);
    expect(screen.getByText('2 dismissed')).not.toBeNull();
    fireEvent.click(screen.getByText('Show dismissed hints again'));
    expect(state().dismissed).toEqual([]);
  });

  it("turns them back on with the tab's Reset settings, keeping the dismissed ones", async () => {
    useHintStore.setState({ dismissed: ['controls-intro'], hintsDisabled: true });
    render(<GeneralSettings />);
    await act(async () => {
      fireEvent.click(screen.getByText('Reset settings'));
    });
    expect(state().hintsDisabled).toBe(false);
    expect(state().dismissed).toEqual(['controls-intro']);
  });
});
