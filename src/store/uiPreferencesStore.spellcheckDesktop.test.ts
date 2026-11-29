/**
 * In the desktop app the built-in checker stays the default (DSK-92): Linux's
 * WebKitGTK ships with native spell checking off. A stored Custom from before
 * DSK-92 therefore stays Custom there, still as nobody's choice.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../platform/runtime', () => ({ IS_TAURI: true, isTauri: () => true }));

beforeEach(() => {
  localStorage.clear();
});

describe('spellcheck default in the desktop app', () => {
  it('is the built-in checker', async () => {
    const { DEFAULT_SPELLCHECK_MODE, useUIPreferencesStore } = await import('./uiPreferencesStore');
    expect(DEFAULT_SPELLCHECK_MODE).toBe('custom');
    expect(useUIPreferencesStore.getState().appearancePrefs).toMatchObject({
      spellcheck: 'custom',
      spellcheckChosen: false,
    });
  });

  it('keeps a stored Custom from before DSK-92 as the default', async () => {
    const { resolveSpellcheck } = await import('./uiPreferencesStore');
    expect(resolveSpellcheck({ spellcheck: 'custom' })).toEqual({ spellcheck: 'custom', spellcheckChosen: false });
    expect(resolveSpellcheck({ spellcheck: 'system' })).toEqual({ spellcheck: 'system', spellcheckChosen: true });
  });
});
