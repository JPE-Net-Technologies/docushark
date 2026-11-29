/**
 * The app draws its own selects (DSK-93). A native <select> ignores the theme
 * (its menu was unreadable in dark mode) and looks different on every platform,
 * and the code block's was near impossible to use (DSK-18). None may come
 * back: use RichSelect, CompactSelect for a labelled form row, or
 * SegmentedControl for a few short choices.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

/** The code without its comments, which may name the element. */
const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

describe('selects', () => {
  it('are never the native element', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => /<select[\s>]/.test(withoutComments(readFileSync(file, 'utf-8'))))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
