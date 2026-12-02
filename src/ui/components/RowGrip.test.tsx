/**
 * One grip for dragging rows (DSK-294): the Layers rows, the Pages rows, the
 * member lists in Properties and the collaborators pill. Its target is at
 * least 24px for a mouse and 44px for a finger, reaching away from the row's
 * content; it shows with its row on a desktop and always under a finger.
 * jsdom lays nothing out, so the sizes are held by a contract on the CSS.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { RowGrip, ROW_GRIP_HOST } from './RowGrip';

const css = readFileSync(resolve(process.cwd(), 'src/ui/components/rowGrip.css'), 'utf8');

/** The text of an @media block. */
function media(query: string): string {
  const at = css.indexOf(`@media ${query} {`);
  if (at < 0) return '';
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
  }
  return '';
}

/** A rule's body by exact selector, outside @media blocks. */
function rule(selector: string): string {
  const outside = css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '');
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return outside.match(new RegExp(`(?:^|\\})\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)?${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
}

describe('RowGrip', () => {
  it('carries the drag props it is given', () => {
    const onPointerDown = vi.fn();
    render(<RowGrip role="button" tabIndex={0} aria-label="Drag to reorder" onPointerDown={onPointerDown} />);
    const grip = screen.getByRole('button', { name: 'Drag to reorder' });
    fireEvent.pointerDown(grip);
    expect(onPointerDown).toHaveBeenCalledOnce();
    expect(grip.classList.contains('row-grip')).toBe(true);
  });

  it('has a target 24px across for a mouse and 44px for a finger, from a 16px mark', () => {
    expect(rule('.row-grip')).toMatch(/--row-grip-hit:\s*24px/);
    expect(rule('.row-grip')).toMatch(/width:\s*16px/);
    expect(media('(pointer: coarse)')).toMatch(/--row-grip-hit:\s*44px/);
    const target = rule('.row-grip::before');
    expect(target).toMatch(/width:\s*var\(--row-grip-hit\)/);
    expect(target).toMatch(/height:\s*var\(--row-grip-hit\)/);
    // Its right side on the mark's: it reaches away from the row's content.
    expect(target).toMatch(/right:\s*0/);
  });

  it('shows with its row only where hover is real, and always under a finger', () => {
    const desktop = media('(hover: hover) and (pointer: fine)');
    expect(desktop).toMatch(/\.row-grip\s*\{\s*opacity:\s*0;/);
    expect(desktop).toContain(`.${ROW_GRIP_HOST}:hover .row-grip`);
    expect(css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '')).not.toMatch(/:hover/);
    expect(media('(hover: none), (pointer: coarse)')).toMatch(/opacity:\s*0\.55/);
    expect(css).toContain(`.${ROW_GRIP_HOST}:focus-within .row-grip`);
  });
});
