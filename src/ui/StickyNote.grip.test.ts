/**
 * The sticky note's resize grip was a 14px target. It now has the sizes of the
 * edge handles and row grips (DSK-294): 24px for a mouse and 44px for a finger.
 * jsdom lays nothing out, so the sizes are held by a contract on the CSS.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/ui/StickyNote.css'), 'utf8');

describe('the sticky note’s resize grip (StickyNote.css)', () => {
  it('is 24px across for a mouse', () => {
    const base = css.match(/(?:^|\})\s*(?:\/\*[\s\S]*?\*\/\s*)?\.note-resize-handle\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(base).toMatch(/width:\s*24px/);
    expect(base).toMatch(/height:\s*24px/);
  });

  it('is 44px across for a finger', () => {
    const coarse = css.match(/@media \(pointer: coarse\)\s*\{\s*\.note-resize-handle\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(coarse).toMatch(/width:\s*44px/);
    expect(coarse).toMatch(/height:\s*44px/);
  });
});
