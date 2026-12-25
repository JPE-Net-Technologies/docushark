import { describe, it, expect } from 'vitest';
import { breakOversizedWord, breaksBesideEquation, breakTokens, wrapTokens } from './lineBreaks';

/** One unit per character (a UTF-16 pair counts once). */
const perChar = (s: string): number => [...s].length;

describe('breakTokens (DSK-247)', () => {
  it('splits text that breaks at spaces exactly as before', () => {
    for (const text of ['Hello world', '  leading', 'trailing  ', 'a  b   c', 'one', '', 'Ünïcödé — dash, “quotes”']) {
      expect(breakTokens(text)).toEqual(text.split(/( +)/).filter((part) => part.length > 0));
    }
  });

  it('makes every CJK character a place to break', () => {
    expect(breakTokens('中文文本')).toEqual(['中', '文', '文', '本']);
    expect(breakTokens('한국어')).toEqual(['한', '국', '어']);
    expect(breakTokens('PDF用の文書')).toEqual(['PDF', '用', 'の', '文', '書']);
  });

  it('never starts a line with a stop, a closing bracket or a small kana', () => {
    expect(breakTokens('中文。好')).toEqual(['中', '文。', '好']);
    expect(breakTokens('ちょっと')).toEqual(['ちょっ', 'と']);
    expect(breakTokens('文字」です')).toEqual(['文', '字」', 'で', 'す']);
    expect(breakTokens('中文, English')).toEqual(['中', '文,', ' ', 'English']);
  });

  it('never ends a line with an opening bracket', () => {
    expect(breakTokens('「引用」')).toEqual(['「引', '用」']);
    expect(breakTokens('他说（你好）')).toEqual(['他', '说', '（你', '好）']);
  });

  it('joins back into the text', () => {
    for (const text of ['「中文」と、English text。한국어 문장.', ' 中 文 ', '😀 emoji 中😀文', '（（中））']) {
      expect(breakTokens(text).join('')).toBe(text);
    }
  });
});

describe('breakOversizedWord', () => {
  it('never splits a character outside the BMP', () => {
    // jsPDF measures by UTF-16 unit, so half an emoji fits where a whole one doesn't.
    const pieces = breakOversizedWord('😀😀😀', 3, (s) => s.length);
    expect(pieces).toEqual(['😀', '😀', '😀']);
  });

  it('never splits an emoji with its joiners', () => {
    // A family is 8 UTF-16 units: at 10 a line, each piece is one whole family.
    expect(breakOversizedWord('👨‍👩‍👧👨‍👩‍👧', 10, (s) => s.length)).toEqual(['👨‍👩‍👧', '👨‍👩‍👧']);
  });

  it('breaks as before where every character is one UTF-16 unit', () => {
    expect(breakOversizedWord('abcdefghij', 4, (s) => s.length)).toEqual(['abcd', 'efgh', 'ij']);
  });
});

describe('wrapTokens (DSK-247)', () => {
  it('wraps CJK text between characters', () => {
    expect(wrapTokens('中文文本排版测试', 3, perChar)).toEqual(['中文文', '本排版', '测试']);
  });

  it('keeps a stop with the character before it', () => {
    // At 4, "中文排版" fills the line and "。" would open the next: "版。" moves down whole.
    expect(wrapTokens('中文排版。测试', 4, perChar)).toEqual(['中文排', '版。测试']);
  });

  it('breaks Hangul between syllables, as browsers do', () => {
    expect(wrapTokens('한국어 문장 입니다', 4, perChar)).toEqual(['한국어', '문장 입', '니다']);
  });

  it('drops the space a line breaks at', () => {
    expect(wrapTokens('one two three', 7, perChar)).toEqual(['one two', 'three']);
  });

  it('breaks a piece wider than a line by characters', () => {
    expect(wrapTokens('a supercalifragilistic word', 5, perChar)).toEqual([
      'a',
      'super',
      'calif',
      'ragil',
      'istic',
      'word',
    ]);
  });

  it('keeps the spaces a paragraph opens with, as a code line’s indentation', () => {
    expect(wrapTokens('    中文排版测试', 6, perChar)).toEqual(['    中文', '排版测试']);
  });

  it('keeps an empty paragraph as an empty line', () => {
    expect(wrapTokens('', 10, perChar)).toEqual(['']);
  });
});

describe('breaksBesideEquation', () => {
  it('breaks at spaces, and keeps the words and punctuation an equation touches', () => {
    expect(['an ', 'non-', '(', 'x'].map((text) => breaksBesideEquation(text, 'before'))).toEqual([true, false, false, false]);
    expect([' in', '-th', '),', '.'].map((text) => breaksBesideEquation(text, 'after'))).toEqual([true, false, false, false]);
  });

  it('breaks beside Chinese and Japanese as between their characters', () => {
    expect(['当', '「', '（'].map((text) => breaksBesideEquation(text, 'before'))).toEqual([true, false, false]);
    expect(['时', '。', '」'].map((text) => breaksBesideEquation(text, 'after'))).toEqual([true, false, false]);
  });
});
