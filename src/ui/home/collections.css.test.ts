/**
 * What jsdom can't lay out of the collections, pinned in the stylesheets. A name can have 120 characters and no
 * space to break it at, a workspace's too: it's cut short, or broken in a question, and never pushes anything
 * aside. And the chip on a card can be read in both themes. How it looks was checked in a browser.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from '../../utils/color';

const css = (path: string) => readFileSync(resolve(process.cwd(), 'src', path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The declarations of the first rule that starts with `selector`. */
function rule(path: string, selector: string): string {
  const source = css(path);
  const at = source.search(new RegExp(`^${selector.replace(/[.[\]"]/g, '\\$&')}(,[^{]*)? \\{`, 'm'));
  expect(at, `no rule for ${selector} in ${path}`).toBeGreaterThanOrEqual(0);
  return source.slice(source.indexOf('{', at) + 1, source.indexOf('}', at));
}

describe('a long name', () => {
  it.each([
    ['of a collection in the sidebar', 'ui/home/DocumentsHome.css', '.dh-nav-label'],
    ['over the collections of one place', 'ui/home/DocumentsHome.css', '.dh-place-name'],
    ['over the documents', 'ui/home/DocumentsHome.css', '.dh-crumb strong'],
    ['of where the collection lives', 'ui/home/DocumentsHome.css', '.dh-crumb-place'],
    ['on a card', 'ui/DocumentCard.css', '.document-card__collection-name'],
    ['over a section of the grouped list', 'ui/settings/DocumentBrowser.css', '.document-browser__section-title'],
    ['in a menu', 'ui/components/DropdownMenu.css', '.dropdown-menu__label'],
    ['over a part of a menu', 'ui/components/DropdownMenu.css', '.dropdown-menu__heading'],
    ['over a part of a menu on a phone', 'ui/components/DropdownMenuSheet.css', '.dropdown-sheet__heading'],
    ['to choose in a dialog', 'ui/confirm/ConfirmDialog.css', '.confirm-dialog__choice-btn'],
  ])('%s is cut short', (_, path, selector) => {
    const name = rule(path, selector);
    expect(name).toMatch(/overflow:\s*hidden/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/white-space:\s*nowrap/);
  });

  it('is broken in a question, which has it whole', () => {
    expect(rule('ui/confirm/ConfirmDialog.css', '.confirm-dialog__title')).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('doesn’t widen the sidebar', () => {
    expect(rule('ui/home/DocumentsHome.css', '.dh-side')).toMatch(/min-width:\s*0/);
  });
});

describe('the collection on a card', () => {
  const token = (theme: string, name: string) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(rule('index.css', theme))![1]!;
  const chip = rule('ui/DocumentCard.css', '.document-card__collection-chip');
  const [, text] = /[^-]color:\s*var\((--[\w-]+)\)/.exec(chip)!;
  const [, paper] = /background:\s*var\((--[\w-]+)\)/.exec(chip)!;

  it.each([['light', ':root'], ['dark', '[data-theme="dark"]']])('can be read in the %s theme', (_, theme) => {
    expect(contrastRatio(token(theme, text!), token(theme, paper!))).toBeGreaterThanOrEqual(4.5);
  });
});

it('a collection’s colour is only ever a colour in the cards of recent work', () => {
  const uses = ['ui/home/DocumentPreview.css', 'ui/home/DocumentsHome.css'].flatMap((path) =>
    [...css(path).matchAll(/([\w-]+):[^;{}]*--rcard-accent/g)].map(([, property]) => property),
  );
  expect(uses.length).toBeGreaterThan(0);
  expect(uses.filter((property) => !['background-color', 'border-color', 'border'].includes(property!))).toEqual([]);
});
