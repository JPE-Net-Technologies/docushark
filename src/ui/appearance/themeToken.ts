/**
 * Theme share tokens (DSK-46): a custom theme, light and dark together, as one
 * line of text to copy, send and paste. Pasting one sets both bases at once.
 *
 * A token is someone else's data, so reading one is strict: only the four
 * colour slots, and only hex colours (`#abc` or `#aabbcc`); anything else in
 * it is dropped, and text that isn't a token is refused. The colours become
 * CSS custom properties, so nothing but a colour may reach them.
 */

import type { ThemeBuild, ThemeColorSlot, ThemeInputs } from '../../store/uiPreferencesStore';

/** What every token starts with: says what it is, and which version wrote it. */
export const THEME_TOKEN_PREFIX = 'docushark-theme-1:';

const SLOTS: readonly ThemeColorSlot[] = ['primary', 'cta', 'surface', 'text'];
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Base64url without padding: safe to paste anywhere, and only ASCII goes in. */
function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  } catch {
    return null;
  }
}

/** Only the colour slots, and only hex colours, from what a token says for one base. */
function readInputs(value: unknown): ThemeInputs {
  const out: ThemeInputs = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const slot of SLOTS) {
    const colour = (value as Record<string, unknown>)[slot];
    if (typeof colour === 'string' && HEX.test(colour)) out[slot] = colour.toLowerCase();
  }
  return out;
}

/** The token for a custom theme: both bases' colours. */
export function themeToken(build: ThemeBuild): string {
  const json = JSON.stringify({ light: readInputs(build.light), dark: readInputs(build.dark) });
  return THEME_TOKEN_PREFIX + toBase64Url(json);
}

/** The theme in a pasted token, or null when the text isn't one. */
export function readThemeToken(text: string): ThemeBuild | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(THEME_TOKEN_PREFIX)) return null;
  const json = fromBase64Url(trimmed.slice(THEME_TOKEN_PREFIX.length));
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { light, dark } = parsed as { light?: unknown; dark?: unknown };
  return { light: readInputs(light), dark: readInputs(dark) };
}
