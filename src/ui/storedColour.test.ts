/**
 * A colour out of a document or a workspace is painted with `background-color`,
 * which takes a colour and nothing else.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const UI = join(process.cwd(), 'src');
const files = (ends: RegExp) => readdirSync(UI, { recursive: true, encoding: 'utf8' }).filter((f) => ends.test(f) && !/\.test\./.test(f));

/** `background: colour` in any object, and `{ background }` in a style. */
const SHORTHAND = /(?:^|[{,])\s*background: (?!['"`])([^,}\n]+)|[sS]tyle=\{\{(?:[^}]*?,)?\s*(background)(?=\s*[,}])/gm;

describe('a stored colour', () => {
  it('is never given to the shorthand in a style', () => {
    const found = files(/\.tsx$/).flatMap((file) =>
      [...readFileSync(join(UI, file), 'utf8').matchAll(SHORTHAND)].map((m) => `${file}: ${(m[1] ?? m[2])!.trim()}`),
    );
    // An option of the export, and two of the app's own colours.
    expect(found.sort()).toEqual([
      'ui/ExportDialog.tsx: useTransparent ? null : background',
      "ui/settings/AppearanceSettings.tsx: PROSE_BACKGROUNDS[id].value ?? 'var(--bg-primary)'",
      'ui/settings/AppearanceSettings.tsx: preset[activeBase].primary ?? baseSwatch.primary',
    ]);
  });

  it('nor through a page tab’s variables', () => {
    const css = files(/\.css$/).map((file) => readFileSync(join(UI, file), 'utf8')).join('\n');
    expect(css).toContain('background-color: var(--tab-color');
    expect(css).not.toMatch(/background: [^;]*var\(--(tab-color|group-color|person-color|note-|rcard-accent)/);
  });
});
