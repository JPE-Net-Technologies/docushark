/**
 * `.a ~ *` is tried on every element of the app, against all the siblings
 * before it. A long document is one list of paragraphs: with 8,000 of them, one
 * such rule for the properties panel made every restyle take a quarter of a
 * second, a theme change for one, where 15 ms do. With a class of an ancestor in
 * front, the browser rules an element out at once.
 */
import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** The selectors of a stylesheet that end in "any element after this". */
function anyAfter(css: string): string[] {
  const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)].flatMap(([, list]) => list!.split(','));
  return selectors.map((selector) => selector.trim()).filter((selector) => /[~+]\s*(\*|:)[^\s]*$/.test(selector));
}

const hasAncestor = (selector: string) => /\S\s+[^\s~+>]+\s*[~+]/.test(selector.replace(/\s*>\s*/g, ' '));

it('a rule for any element after another names an ancestor of both', () => {
  const src = resolve(process.cwd(), 'src');
  const found = (readdirSync(src, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.css'))
    .flatMap((file) => anyAfter(readFileSync(resolve(src, file), 'utf-8')).map((selector) => ({ file, selector })));
  expect(found.map(({ selector }) => selector)).toContain('.property-panel .style-row[data-open] ~ *:not(.style-row-layer)');
  expect(found.filter(({ selector }) => !hasAncestor(selector))).toEqual([]);
});

it('knows such a rule when it sees one', () => {
  expect(anyAfter('/* .x ~ * */ .a ~ * { color: red } .b ~ .c { } .d + *:not(.e), .f .g ~ * { }')).toEqual(['.a ~ *', '.d + *:not(.e)', '.f .g ~ *']);
  expect(['.a ~ *', '.d + *:not(.e)', '.f .g ~ *', '.f > .g ~ *'].map(hasAncestor)).toEqual([false, false, true, true]);
});
