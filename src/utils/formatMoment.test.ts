import { describe, expect, it } from 'vitest';
import { formatMoment, formatMoments } from './formatMoment';

describe('formatMoment', () => {
  const year = new Date().getFullYear();
  const at = (y: number, seconds = 0) => new Date(y, 11, 12, 14, 5, seconds).getTime();

  it('gives the day and the time, and the year when it isn’t this one', () => {
    for (const moment of [formatMoment(at(year)), formatMoment(at(2020))]) {
      expect(moment).toMatch(/\b12\b/);
      expect(moment).toMatch(/\b(14|2):05\b/); // however the locale counts the hours
    }
    expect(formatMoment(at(year))).not.toContain(String(year));
    expect(formatMoment(at(2020))).toContain('2020');
  });

  it('tells two moments apart by their seconds, only when they read the same without', () => {
    const [early, late] = formatMoments(at(year, 7), at(year, 42));
    expect(early).toContain(':05:07');
    expect(late).toContain(':05:42');
    expect(formatMoments(at(2020), at(year))).toEqual([formatMoment(at(2020)), formatMoment(at(year))]);
  });
});
