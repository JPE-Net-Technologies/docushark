/**
 * Every path an export can draw must replay off the screen (DSK-44). A native
 * `Path2D` keeps its segments to itself, so on jsPDF's context it draws
 * nothing, and nothing says so. Paths are `RecordedPath`s everywhere except
 * where only the screen ever draws them.
 */
import { it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Drawn only on the screen: the shape picker's previews never reach an export. */
const SCREEN_ONLY = new Set(['src/ui/ShapePicker.tsx']);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

it('builds no native Path2D where an export could draw it', () => {
  const root = process.cwd();
  const offenders = sources(join(root, 'src'))
    .map((file) => relative(root, file))
    .filter((file) => !SCREEN_ONLY.has(file) && /new Path2D\(/.test(readFileSync(file, 'utf8')));
  expect(offenders).toEqual([]);
});

it('still finds the screen-only one, so the scan is looking', () => {
  expect(readFileSync(join(process.cwd(), 'src/ui/ShapePicker.tsx'), 'utf8')).toMatch(/new Path2D\(/);
});
