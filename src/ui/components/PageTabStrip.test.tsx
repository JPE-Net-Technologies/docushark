import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PageTabStrip, type PageTabStripItem } from './PageTabStrip';

const ITEMS: PageTabStripItem[] = [
  { id: 'canvas:a', label: 'Diagram 1' },
  { id: 'canvas:b', label: 'Diagram 2' },
  { id: 'canvas:c', label: 'Diagram 3' },
];

function renderStrip(onSelect = vi.fn(), activeId = 'canvas:a') {
  const utils = render(
    <PageTabStrip
      ariaLabel="Pages"
      items={ITEMS}
      activeId={activeId}
      onSelect={onSelect}
      renderTab={(item, _index, tab) => (
        <button key={item.id} data-tab-key={item.id} role="tab" tabIndex={tab.tabIndex}>
          {item.label}
        </button>
      )}
    />
  );
  return { ...utils, onSelect };
}

describe('PageTabStrip', () => {
  beforeEach(() => {
    // ResizeObserver isn't in jsdom; a no-op stub lets the effect attach.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders all tabs, with one tab stop on the current page’s tab', () => {
    renderStrip(vi.fn(), 'canvas:b');
    expect(screen.getByText('Diagram 1')).toBeTruthy();
    expect(screen.getByText('Diagram 3')).toBeTruthy();
    const stops = screen.getAllByRole('tab').filter((t) => t.tabIndex === 0);
    expect(stops.map((t) => t.textContent)).toEqual(['Diagram 2']);
  });

  it('renders the add button and passes its rect to onAdd', () => {
    const onAdd = vi.fn();
    render(
      <PageTabStrip
        items={ITEMS}
        activeId="canvas:a"
        onSelect={() => {}}
        onAdd={onAdd}
        addTitle="Add a page"
        addExpanded={false}
        renderTab={(item) => (
          <button key={item.id} data-tab-key={item.id}>
            {item.label}
          </button>
        )}
      />
    );
    const add = screen.getByLabelText('Add a page');
    // It opens a menu, and says so.
    expect(add.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(add);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0]![0]).toBeDefined();
  });

  it('opens the focused tab by its key on Enter, and moves between tabs with the arrows', () => {
    const { onSelect } = renderStrip();
    const [first, second] = screen.getAllByRole('tab');
    first!.focus();
    fireEvent.keyDown(first!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('canvas:b');
  });

  it('keeps the current tab in view when the row changes width (DSK-260)', () => {
    let onResize: () => void = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          onResize = cb;
        }
        observe() {}
        disconnect() {}
      }
    );
    renderStrip();
    const row = screen.getByRole('tablist');
    const open = row.querySelector<HTMLElement>('[data-tab-key="canvas:a"]')!;
    const box = (left: number, right: number) => () => ({ left, right }) as DOMRect;
    // The row narrowed: the open tab (60-180) now ends past its right edge (150).
    row.getBoundingClientRect = box(0, 150);
    open.getBoundingClientRect = box(60, 180);
    row.scrollLeft = 10;
    onResize();
    expect(row.scrollLeft).toBe(40);

    // Scrolled past its start: back to its left edge.
    open.getBoundingClientRect = box(-25, 95);
    onResize();
    expect(row.scrollLeft).toBe(15);
  });

  it('says when two tabs can be lit at once', () => {
    const { rerender } = renderStrip();
    expect(screen.getByRole('tablist').getAttribute('aria-multiselectable')).toBeNull();
    rerender(
      <PageTabStrip
        ariaLabel="Pages"
        items={ITEMS}
        activeId="canvas:a"
        onSelect={() => {}}
        multiselectable
        renderTab={(item) => (
          <button key={item.id} data-tab-key={item.id}>
            {item.label}
          </button>
        )}
      />
    );
    expect(screen.getByRole('tablist').getAttribute('aria-multiselectable')).toBe('true');
  });
});
