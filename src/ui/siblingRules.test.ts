/**
 * `.a ~ b` is tried on every `b` of the app, against all the siblings before it.
 * A long document is one list of paragraphs: with 8,000 of them, one such rule for
 * the properties panel made every restyle take a quarter of a second, a theme change
 * for one, where 15 ms do. So each is listed here, with why it's quick. The class of
 * an ancestor in front, one that writing never has, lets the browser rule an element
 * out at once.
 */
import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const QUICK = [
  '.property-panel .style-row[data-open] ~ *:not(.style-row-layer)', // the panel holds a few dozen elements
];

/** The selectors of a stylesheet with `~` between two elements. */
function siblingSelectors(css: string): string[] {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g);
  const selectors = [...rules].flatMap(([, list]) => list!.split(/,(?![^(]*\))/)).map((selector) => selector.trim().replace(/\s+/g, ' '));
  return selectors.filter((selector) => !selector.startsWith('@') && /~(?!=)/.test(selector));
}

it('every rule for what comes after an element is known to be quick', () => {
  const src = resolve(process.cwd(), 'src');
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.css'));
  expect(files.length).toBeGreaterThan(50);
  expect(files.flatMap((file) => siblingSelectors(readFileSync(resolve(src, file), 'utf-8')))).toEqual(QUICK);
});

it('finds them however they are written', () => {
  const css = '/* .x ~ * */ .a ~ p { } @media (min-width: 1px) { .b~ *,\n.c .d:is(.e, .f) ~ .g { } } .h + .i, [class~="j"] { }';
  expect(siblingSelectors(css)).toEqual(['.a ~ p', '.b~ *', '.c .d:is(.e, .f) ~ .g']);
});
