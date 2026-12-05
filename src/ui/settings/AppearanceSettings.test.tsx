import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppearanceSettings } from './AppearanceSettings';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { useSettingsStore } from '../../store/settingsStore';
import { themeToken } from '../appearance/themeToken';

describe('AppearanceSettings', () => {
  it('renders the theme builder + comfort controls', () => {
    render(<AppearanceSettings />);
    expect(screen.getByRole('radiogroup', { name: 'Theme base' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Interface animations' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Spacing density' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'Interface size' })).toBeTruthy();
    // Theme color slots + the Surprise-me generator are present.
    expect(screen.getByText('Primary')).toBeTruthy();
    expect(screen.getByText('Surface')).toBeTruthy();
    expect(screen.getByText('Surprise me')).toBeTruthy();
    // Prose background presets render.
    expect(screen.getByText('Prose background')).toBeTruthy();
    expect(screen.getByText('Glow')).toBeTruthy();
    // Rounded-tables opt-out (JP-416).
    expect(screen.getByText('Rounded tables')).toBeTruthy();
  });

  // JP-107 regression: the DocuShark title-bar control is desktop-only. In the
  // test (web) environment `windowControls.isSupported()` is false (IS_TAURI is
  // false), so the entire Title bar section — header included — must be absent.
  it('does not render the title-bar section on the web app', () => {
    render(<AppearanceSettings />);
    expect(screen.queryByText(/use docushark's title bar/i)).toBeNull();
    expect(screen.queryByText('Title bar')).toBeNull();
  });
});

describe('sharing a theme (DSK-46)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useUIPreferencesStore.getState().resetThemeBuild();
  });

  it('copies both bases as a token', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    act(() => {
      useUIPreferencesStore.getState().setThemeInputs('light', { primary: '#1d4ed8' });
      useUIPreferencesStore.getState().setThemeInputs('dark', { cta: '#f59e0b' });
    });
    render(<AppearanceSettings />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Share theme/ }));
    });
    expect(writeText).toHaveBeenCalledWith(themeToken({ light: { primary: '#1d4ed8' }, dark: { cta: '#f59e0b' } }));
  });

  it("applies a pasted token's light and dark colours", () => {
    render(<AppearanceSettings />);
    const token = themeToken({ light: { surface: '#fafaf9' }, dark: { text: '#e5e7eb' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Theme token' }), { target: { value: token } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(useUIPreferencesStore.getState().appearancePrefs.themeInputs).toEqual({
      light: { surface: '#fafaf9' },
      dark: { text: '#e5e7eb' },
    });
    expect((screen.getByRole('textbox', { name: 'Theme token' }) as HTMLInputElement).value).toBe('');
  });

  it("says so, and changes nothing, when the text isn't a token", () => {
    act(() => useUIPreferencesStore.getState().setThemeInputs('light', { primary: '#1d4ed8' }));
    render(<AppearanceSettings />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Theme token' }), { target: { value: '#ff0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByRole('alert').textContent).toBe("That isn't a DocuShark theme token.");
    expect(useUIPreferencesStore.getState().appearancePrefs.themeInputs.light).toEqual({ primary: '#1d4ed8' });
  });
});

describe('the agent-changes setting (DSK-14)', () => {
  afterEach(() => {
    cleanup();
    useSettingsStore.getState().setShowAgentHighlights(true);
  });

  it('turns the marks on what an agent changed off, and on again', () => {
    render(<AppearanceSettings />);
    // Named for what it does: "Agent changes" alone sounded like letting agents change things.
    const toggle = screen.getByRole('switch', { name: 'Highlight agent changes' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    expect(useSettingsStore.getState().showAgentHighlights).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    expect(useSettingsStore.getState().showAgentHighlights).toBe(true);
  });
});
