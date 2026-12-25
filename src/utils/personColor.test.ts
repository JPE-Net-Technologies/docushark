import { describe, expect, it } from 'vitest';
import { PERSON_COLORS, personColor } from './personColor';

/** WCAG contrast of a hex colour against white. */
function contrastWithWhite(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 1.05 / (0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) + 0.05);
}

describe('personColor', () => {
  it('gives every member of a workspace their own colour until the colours run out', () => {
    const members = PERSON_COLORS.map((_, i) => `member-${i}`);
    expect(new Set(members.map((id) => personColor(id, members))).size).toBe(PERSON_COLORS.length);
  });

  it('gives a person the same colour every time, member or not', () => {
    expect(personColor('u-9', ['u-1', 'u-9'])).toBe(PERSON_COLORS[1]);
    expect(personColor('someone')).toBe(personColor('someone'));
    expect(PERSON_COLORS).toContain(personColor('0b6f7a1e-6c1c-4c55-9d1a-3f3f7e0a2f11'));
  });

  it('holds white text, and is hex with six digits, as the caret needs', () => {
    for (const color of PERSON_COLORS) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastWithWhite(color), color).toBeGreaterThanOrEqual(4.5);
    }
  });
});
