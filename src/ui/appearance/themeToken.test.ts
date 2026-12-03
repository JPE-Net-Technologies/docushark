/**
 * Theme share tokens (DSK-46): a theme, light and dark, round-trips through
 * one line of text, and reading a pasted token is strict: the four colour
 * slots and hex colours only, and anything that isn't a token is refused.
 */
import { describe, expect, it } from 'vitest';
import { THEME_TOKEN_PREFIX, readThemeToken, themeToken } from './themeToken';

/** A token carrying `payload` as it stands, for tokens the app wouldn't write. */
const forged = (payload: unknown) =>
  THEME_TOKEN_PREFIX + btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('a theme token', () => {
  it('carries both bases, and reads back the same', () => {
    const build = { light: { primary: '#1d4ed8', surface: '#fafaf9' }, dark: { cta: '#f59e0b', text: '#e5e7eb' } };
    const token = themeToken(build);
    expect(token.startsWith(THEME_TOKEN_PREFIX)).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9:_-]+$/);
    expect(readThemeToken(token)).toEqual(build);
  });

  it('reads with spaces or a line break around it', () => {
    const token = themeToken({ light: { primary: '#abcdef' }, dark: {} });
    expect(readThemeToken(`  ${token}\n`)).toEqual({ light: { primary: '#abcdef' }, dark: {} });
  });

  it('of the default theme reads as no colours at all', () => {
    expect(readThemeToken(themeToken({ light: {}, dark: {} }))).toEqual({ light: {}, dark: {} });
  });
});

describe('reading a pasted token', () => {
  it("refuses text that isn't one", () => {
    expect(readThemeToken('')).toBeNull();
    expect(readThemeToken('#1d4ed8')).toBeNull();
    expect(readThemeToken('docushark-theme-2:e30')).toBeNull();
    expect(readThemeToken(`${THEME_TOKEN_PREFIX}not base64!`)).toBeNull();
    expect(readThemeToken(`${THEME_TOKEN_PREFIX}${btoa('{broken')}`)).toBeNull();
    expect(readThemeToken(forged(['#fff']))).toBeNull();
  });

  it('keeps only hex colours in the four slots, lower-cased', () => {
    const read = readThemeToken(
      forged({
        light: { primary: '#ABC', cta: 'red', surface: 'url(https://example.com/x)', text: '#12345', extra: '#000000' },
        dark: { primary: 'var(--x)', text: '#AABBCC' },
        script: '<b>',
      }),
    );
    expect(read).toEqual({ light: { primary: '#abc' }, dark: { text: '#aabbcc' } });
  });

  it('takes a missing base as no colours', () => {
    expect(readThemeToken(forged({ dark: { primary: '#123456' } }))).toEqual({ light: {}, dark: { primary: '#123456' } });
  });
});
