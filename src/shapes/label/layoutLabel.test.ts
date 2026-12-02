import { describe, it, expect } from 'vitest';
import { diamondLineWidths, layoutLabel } from './layoutLabel';
import { packIntoWidths } from './wrap';
import type { Measurer } from './LabelSpec';

const fakeMeasure: Measurer = (text, fontPx) => text.length * fontPx * 0.5;

const base = {
  fontSize: 10,
  fontFamily: 'sans-serif',
  minFontSize: 4,
} as const;

describe('layoutLabel — overflow', () => {
  it('word-wraps and clips lines past the box height', () => {
    // font 10 → lineHeight 12. maxHeight 13 → only 1 line fits.
    const layout = layoutLabel(
      { ...base, text: 'hello world foo', overflow: 'overflow', maxWidth: 60, maxHeight: 13 },
      fakeMeasure
    );
    expect(layout.lines).toEqual(['hello world']);
    expect(layout.clipped).toBe(true);
    expect(layout.fontSize).toBe(10);
  });

  it('keeps all lines when they fit', () => {
    const layout = layoutLabel(
      { ...base, text: 'hello world foo', overflow: 'overflow', maxWidth: 60, maxHeight: 1000 },
      fakeMeasure
    );
    expect(layout.lines).toEqual(['hello world', 'foo']);
    expect(layout.clipped).toBe(false);
  });
});

describe('layoutLabel — break-word', () => {
  it('breaks an oversized token to fit width', () => {
    const layout = layoutLabel(
      { ...base, text: 'aaaaaaaaaa', overflow: 'break-word', maxWidth: 20, maxHeight: 1000 },
      fakeMeasure
    );
    expect(layout.lines).toEqual(['aaaa', 'aaaa', 'aa']);
  });
});

describe('layoutLabel — squeeze-into', () => {
  it('reduces the font size until the text fits', () => {
    const layout = layoutLabel(
      { ...base, fontSize: 14, text: 'hello', overflow: 'squeeze-into', maxWidth: 10, maxHeight: 1000 },
      fakeMeasure
    );
    expect(layout.fontSize).toBe(4);
    expect(layout.lines).toEqual(['hello']);
    expect(layout.clipped).toBe(false);
  });
});

describe('layoutLabel — singleLine', () => {
  it('collapses newlines to a single line and flags width overflow', () => {
    const layout = layoutLabel(
      {
        ...base,
        text: 'a\nb\nc',
        overflow: 'overflow',
        maxWidth: 5,
        maxHeight: 1000,
        singleLine: true,
      },
      fakeMeasure
    );
    expect(layout.lines).toEqual(['a b c']);
    expect(layout.clipped).toBe(true); // 5 chars * 10 * 0.5 = 25 > 5
  });
});

describe('layoutLabel — a diamond (shape review finding E)', () => {
  // 0.5 × font size per character: "Relationship" is 12 characters.
  const diamond = { ...base, fit: 'diamond' as const, fontSize: 14, minFontSize: 6 };

  it('shrinks a word that runs past the edges until it fits its line', () => {
    const layout = layoutLabel(
      { ...diamond, text: 'Relationship', overflow: 'squeeze-into', maxWidth: 100, maxHeight: 60 },
      fakeMeasure
    );
    // At size f one line has 100 × (1 − 0.6f / 30) − 0.5f = 100 − 2.5f; the word is 6f.
    expect(layout.lines).toEqual(['Relationship']);
    expect(layout.fontSize).toBe(11);
    expect(layout.clipped).toBe(false);
  });

  it('keeps the size when the words fit, wrapping each line to the diamond at its height', () => {
    const text = 'one two three four five six';
    const layout = layoutLabel(
      { ...diamond, text, overflow: 'squeeze-into', maxWidth: 160, maxHeight: 120 },
      fakeMeasure
    );
    expect(layout.fontSize).toBe(14);
    const widths = diamondLineWidths(layout.lines.length, 160, 120, 14 * 1.2, 14)!;
    layout.lines.forEach((line, k) => expect(fakeMeasure(line, 14, 'x')).toBeLessThanOrEqual(widths[k]!));
    expect(layout.lines.join(' ')).toBe(text);
    // A box of the same width would have put more on the first line than the
    // diamond's narrower top allows.
    expect(layout.lines.length).toBeGreaterThan(1);
  });

  it('keeps the size without squeeze-into, clipping what doesn’t fit', () => {
    const layout = layoutLabel(
      { ...diamond, text: 'Relationship', overflow: 'overflow', maxWidth: 100, maxHeight: 60 },
      fakeMeasure
    );
    expect(layout.fontSize).toBe(14);
    expect(layout.clipped).toBe(true);
    expect(layout.lines).toEqual(['Relationship']);
  });

  it('starts a new line at a newline', () => {
    const layout = layoutLabel(
      { ...diamond, text: 'a\nb', overflow: 'squeeze-into', maxWidth: 200, maxHeight: 120 },
      fakeMeasure
    );
    expect(layout.lines).toEqual(['a', 'b']);
  });

  it('gives lines nearer a tip less room, and none past it', () => {
    // Three 12px lines in a 100 × 60 diamond: the middle line's band reaches
    // 6px from the centre, the outer ones 18px.
    expect(diamondLineWidths(3, 100, 60, 12, 10)).toEqual([100 * (1 - 18 / 30) - 5, 100 * (1 - 6 / 30) - 5, 100 * (1 - 18 / 30) - 5]);
    expect(diamondLineWidths(5, 100, 60, 12, 10)).toBeNull();
  });
});

describe('packIntoWidths', () => {
  it('packs words into lines of the given widths, in order', () => {
    // At 10px a character is 5px: "aa" is 10, "aa bb" 25.
    expect(packIntoWidths('aa bb cc', [15, 50], 10, 'x', fakeMeasure)).toEqual(['aa', 'bb cc']);
  });

  it('refuses when the words need more lines, or a word is wider than its line', () => {
    expect(packIntoWidths('aa bb cc', [15, 15], 10, 'x', fakeMeasure)).toBeNull();
    expect(packIntoWidths('aaaaaa', [25], 10, 'x', fakeMeasure)).toBeNull();
  });
});
