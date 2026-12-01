import { describe, it, expect } from 'vitest';
import { emojiClusters, graphemes, isPictureEmoji, rasterizeEmoji } from './emoji';

const nothingCovered = (): boolean => false;
const latinCovered = (cp: number): boolean => cp < 0x0590;

describe('emoji as pictures (DSK-247)', () => {
  it('keeps an emoji with its joiners, modifiers and selectors as one character', () => {
    expect(graphemes('a👨‍👩‍👧🇨🇦1️⃣👍🏽b')).toEqual(['a', '👨‍👩‍👧', '🇨🇦', '1️⃣', '👍🏽', 'b']);
  });

  it('draws as pictures emoji outside the BMP, and any asking for emoji presentation', () => {
    for (const e of ['😀', '👨‍👩‍👧', '🇨🇦', '1️⃣', '❤️']) expect(isPictureEmoji(e, latinCovered), e).toBe(true);
  });

  it('leaves as text a symbol a font has, such as ©, and plain characters', () => {
    expect(isPictureEmoji('©', latinCovered)).toBe(false);
    expect(isPictureEmoji('a', nothingCovered)).toBe(false);
    expect(isPictureEmoji('1', nothingCovered)).toBe(false);
  });

  it('draws a BMP symbol as a picture only when no font has it', () => {
    expect(isPictureEmoji('❤', nothingCovered)).toBe(true);
    expect(isPictureEmoji('❤', () => true)).toBe(false);
  });

  it('gathers each emoji once from everything the export may draw', () => {
    expect([...emojiClusters(['Hi 😀', 'x 😀 🇨🇦', '© only'], latinCovered)]).toEqual(['😀', '🇨🇦']);
  });

  it('makes no pictures where there is no canvas, so those emoji are reported', async () => {
    expect(typeof OffscreenCanvas).toBe('undefined');
    expect((await rasterizeEmoji(['😀'])).size).toBe(0);
  });
});
