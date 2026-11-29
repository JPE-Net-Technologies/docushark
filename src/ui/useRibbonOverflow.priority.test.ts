/**
 * Folding by priority (DSK-255): Home's groups fold into More tools lowest
 * priority first, wherever they sit, with CSS `order` (nothing remounts).
 * jsdom has no layout, so the strip is laid out here as a wrapping flex row:
 * groups in (`order`, document order), each on the current row if it fits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFoldPriority, chooseFolded, hiddenActiveIn, markFoldedGroups } from './useRibbonOverflow';

describe('chooseFolded', () => {
  const priority = (group: { p: number }) => group.p;

  it('folds nothing when everything fits', () => {
    expect(chooseFolded([{ p: 1 }, { p: 2 }], priority, () => true).size).toBe(0);
  });

  it('folds the lowest priority first, and of equal ones the later', () => {
    const a = { p: 2 }, b = { p: 1 }, c = { p: 1 }, d = { p: 3 };
    const order: Array<{ p: number }> = [];
    chooseFolded([a, b, c, d], priority, (folded) => {
      const added = [...folded].find((g) => !order.includes(g));
      if (added) order.push(added);
      return folded.size === 3;
    });
    expect(order).toEqual([c, b, a]);
  });
});

describe('a strip folding by priority', () => {
  let width = 250;
  const ROW = 40;

  function layout(strip: Element): Map<Element, { left: number; top: number; w: number }> {
    const groups = [...strip.querySelectorAll<HTMLElement>('.document-editor-toolbar-group')];
    const placed = new Map<Element, { left: number; top: number; w: number }>();
    let x = 0;
    let row = 0;
    groups
      .map((group, index) => ({ group, index, order: Number(group.style.order || 0) }))
      .sort((a, b) => a.order - b.order || a.index - b.index)
      .forEach(({ group }) => {
        const w = Number(group.dataset['w']);
        if (x > 0 && x + w > width) {
          row += 1;
          x = 0;
        }
        placed.set(group, { left: x, top: row * ROW, w });
        x += w;
      });
    return placed;
  }

  beforeEach(() => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const strip = this.closest('[data-strip]');
      const group = this.closest('.document-editor-toolbar-group');
      const box = strip && group ? layout(strip).get(group)! : { left: 0, top: 0, w: width };
      return {
        left: box.left, top: box.top, right: box.left + box.w, bottom: box.top + 32, width: box.w, height: 32,
        x: box.left, y: box.top, toJSON: () => ({}),
      } as DOMRect;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    width = 250;
  });

  /** Groups as `id:width:priority` (priority left out for none), plus an active button where named. */
  function strip(spec: string[], active?: string): HTMLElement {
    const el = document.createElement('div');
    el.setAttribute('data-strip', '');
    el.innerHTML = spec
      .map((item) => {
        const [id, w, p] = item.split(':');
        const priority = p ? ` data-fold-priority="${p}"` : '';
        const button = `<button class="document-editor-toolbar-btn${id === active ? ' active' : ''}">${id}</button>`;
        return `<div class="document-editor-toolbar-group" data-id="${id}" data-w="${w}"${priority}>${button}</div>`;
      })
      .join('');
    document.body.appendChild(el);
    return el;
  }

  const folded = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLElement>('[data-folded]')].map((group) => group.dataset['id']);
  const firstRow = (el: HTMLElement) =>
    [...layout(el)].filter(([, box]) => box.top === 0).sort((a, b) => a[1].left - b[1].left).map(([g]) => (g as HTMLElement).dataset['id']);

  it('folds from the end when priorities fall along the order, as position did', () => {
    const el = strip(['a:100:50', 'b:100:40', 'c:100:30', 'd:100:20']);
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(folded(el)).toEqual(['c', 'd']);
    expect(firstRow(el)).toEqual(['a', 'b']);
  });

  it('folds the lowest priority first, wherever it sits', () => {
    const el = strip(['a:100:10', 'b:100:40', 'c:100:30', 'd:100:20']);
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(firstRow(el)).toEqual(['b', 'c']);
    expect(folded(el)).toEqual(['a', 'd']);
    // Folded groups keep their order among themselves; the first starts its row.
    expect(el.querySelector('[data-id="a"]')!.hasAttribute('data-row-start')).toBe(true);
  });

  it('keeps a low-priority group in its own place on the first row when there is room for it', () => {
    const el = strip(['a:40:10', 'b:100:40', 'c:100:30', 'd:100:20']);
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(firstRow(el)).toEqual(['a', 'b', 'c']);
    expect(folded(el)).toEqual(['d']);
    expect((el.querySelector('[data-id="a"]') as HTMLElement).style.order).toBe('');
  });

  it('shows on "…" when a group folded by priority holds a control that applies to the selection', () => {
    const el = strip(['a:100:10', 'b:100:40', 'c:100:30'], 'a');
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(hiddenActiveIn(el)).toBe(true);
  });

  it('folds groups without a priority by position, as the rows wrap', () => {
    const el = strip(['a:100', 'b:100', 'c:100']);
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(folded(el)).toEqual(['c']);
    expect([...el.children].every((group) => (group as HTMLElement).style.order === '')).toBe(true);
  });

  it('unfolds when there is room again', () => {
    const el = strip(['a:100:10', 'b:100:40', 'c:100:30', 'd:100:20']);
    applyFoldPriority(el);
    width = 500;
    applyFoldPriority(el);
    markFoldedGroups(el);
    expect(folded(el)).toEqual([]);
    expect(firstRow(el)).toEqual(['a', 'b', 'c', 'd']);
  });
});
