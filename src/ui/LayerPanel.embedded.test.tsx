/**
 * The Layers list in a side panel (DSK-26): no float, header or handles of its
 * own; open groups and the scroll that outlive it; the selection revealed; no
 * edits in a view-only document; "Show properties"; and no re-render when a
 * shape only moves.
 */
import { Profiler, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ readOnly: false }));
vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  useActiveDocReadOnly: () => h.readOnly,
}));

import { LayerPanel } from './LayerPanel';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

function rect(id: string, label = ''): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0, label,
  } as RectangleShape;
}

const scrollIntoView = vi.fn();

beforeEach(() => {
  h.readOnly = false;
  useDocumentStore.getState().clear();
  useHistoryStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  useSessionStore.setState({ expandedLayerGroups: new Set(), layerListScroll: {}, sidePanelRequest: null });
  for (const id of ['r1', 'r2', 'r3', 'r4']) useDocumentStore.getState().addShape(rect(id, `Box ${id}`));
  // r1 and r2 into a group.
  useDocumentStore.getState().groupShapes(['r1', 'r2'], 'grp');
  scrollIntoView.mockClear();
  // jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(cleanup);

const row = (id: string) => document.querySelector<HTMLElement>(`.layer-item[data-layer-id="${id}"]`);

describe('embedded', () => {
  it('has no header, resize handles or float of its own', () => {
    const { container } = render(<LayerPanel embedded />);
    const panel = container.querySelector('.layer-panel')!;
    expect(panel.classList.contains('layer-panel--embedded')).toBe(true);
    expect(panel.querySelector('.layer-panel-header')).toBeNull();
    expect(panel.querySelector('.layer-panel-resize-handle-vertical, .layer-panel-resize-handle-horizontal')).toBeNull();
    expect((panel as HTMLElement).style.height).toBe('');
    expect(row('grp')).not.toBeNull();
    expect(row('r3')).not.toBeNull();
  });

  it('heads the list with a plain "Layers" when docked on its own', () => {
    const { container } = render(<LayerPanel embedded heading />);
    const header = container.querySelector('.layer-panel-header--static')!;
    expect(header.textContent).toBe('Layers (3)');
    // A heading, not the floating panel's collapse toggle.
    fireEvent.click(header);
    expect(row('r3')).not.toBeNull();
  });

  it('still reorders by dragging a row', () => {
    render(<LayerPanel embedded />);
    const r4 = row('r4')!;
    r4.getBoundingClientRect = () => ({ top: 0, bottom: 30, height: 30, left: 0, right: 200, width: 200 }) as DOMRect;
    const dataTransfer = () => ({ setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['grp', 'r3', 'r4']);
    fireEvent.dragStart(row('r3')!, { dataTransfer: dataTransfer() });
    // jsdom has no DragEvent: the height goes on the event itself. The lower
    // half of r4's row is a drop after it in the stacking order.
    const over = createEvent.dragOver(r4, { dataTransfer: dataTransfer() });
    Object.defineProperty(over, 'clientY', { value: 25 });
    fireEvent(r4, over);
    fireEvent.drop(r4, { dataTransfer: dataTransfer() });
    expect(useDocumentStore.getState().shapeOrder).toEqual(['grp', 'r4', 'r3']);
  });

  it('keeps the Escape that closes a row menu from a flyout around it', () => {
    render(<LayerPanel embedded />);
    fireEvent.contextMenu(row('r3')!);
    return new Promise<void>((resolve) => {
      // The menu listens a tick after opening, as it does in the app.
      setTimeout(() => {
        const flyout = vi.fn();
        window.addEventListener('keydown', flyout);
        fireEvent.keyDown(document, { key: 'Escape' });
        window.removeEventListener('keydown', flyout);
        expect(document.querySelector('.layer-context-menu')).toBeNull();
        expect(flyout).not.toHaveBeenCalled();
        resolve();
      }, 0);
    });
  });

  it('keeps its drag handles and front/back in the menu, not on the narrow row', () => {
    render(<LayerPanel embedded />);
    expect(row('r3')!.getAttribute('draggable')).toBe('true');
    expect(within(row('r3')!).queryByTitle('Bring to front')).toBeNull();
    fireEvent.contextMenu(row('r3')!);
    const menu = document.querySelector('.layer-context-menu') as HTMLElement;
    expect(within(menu).getByRole('button', { name: 'Bring to Front' })).toBeTruthy();
  });
});

describe('state that outlives the list', () => {
  it('keeps a group open across an unmount, as when a flyout closes', () => {
    const first = render(<LayerPanel embedded />);
    expect(row('r1')).toBeNull();
    fireEvent.click(within(row('grp')!).getByTitle('Expand'));
    expect(row('r1')).not.toBeNull();
    first.unmount();
    render(<LayerPanel embedded />);
    expect(row('r1')).not.toBeNull();
  });

  it('comes back scrolled where it was on this page', () => {
    // jsdom lays nothing out, so its scrollTop never moves: give it one that does.
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    const tops = new WeakMap<Element, number>();
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) {
        return tops.get(this) ?? 0;
      },
      set(this: Element, value: number) {
        tops.set(this, value);
      },
    });
    try {
      usePageStore.setState({ activePageId: 'page-1' });
      const first = render(<LayerPanel embedded />);
      const list = document.querySelector('.layer-panel-list') as HTMLElement;
      list.scrollTop = 120;
      fireEvent.scroll(list);
      first.unmount();
      expect(useSessionStore.getState().layerListScroll['page-1']).toBe(120);
      render(<LayerPanel embedded />);
      expect((document.querySelector('.layer-panel-list') as HTMLElement).scrollTop).toBe(120);
    } finally {
      Object.defineProperty(Element.prototype, 'scrollTop', original);
    }
  });
});

describe('revealing the selection', () => {
  it('opens the group holding a shape selected on the canvas, and scrolls to its row', () => {
    render(<LayerPanel embedded />);
    scrollIntoView.mockClear();
    act(() => useSessionStore.getState().select(['r2']));
    expect(row('r2')).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(row('r2'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('reveals the whole selection when the list opens', () => {
    act(() => useSessionStore.getState().select(['r1']));
    render(<LayerPanel embedded />);
    expect(row('r1')).not.toBeNull();
    expect(scrollIntoView.mock.contexts[scrollIntoView.mock.contexts.length - 1]).toBe(row('r1'));
  });

  it('ends on the selection when mounting restores an older scroll, StrictMode’s rehearsal included', () => {
    // A log of what moved the list, in order: a restore, or a reveal.
    const moves: string[] = [];
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set(value: number) {
        moves.push(`restore ${value}`);
      },
    });
    scrollIntoView.mockImplementation(function (this: Element) {
      moves.push(`reveal ${(this as HTMLElement).dataset['layerId']}`);
    });
    try {
      usePageStore.setState({ activePageId: 'page-1' });
      useSessionStore.setState({ layerListScroll: { 'page-1': 500 } });
      act(() => useSessionStore.getState().select(['r3']));
      render(
        <StrictMode>
          <LayerPanel embedded />
        </StrictMode>,
      );
      expect(moves[moves.length - 1]).toBe('reveal r3');
    } finally {
      Object.defineProperty(Element.prototype, 'scrollTop', original);
      scrollIntoView.mockImplementation(() => {});
    }
  });

  it('leaves the list alone when a newly selected row is already in view', () => {
    const { container } = render(<LayerPanel embedded />);
    const list = container.querySelector('.layer-panel-list') as HTMLElement;
    list.getBoundingClientRect = () => ({ top: 0, bottom: 300 }) as DOMRect;
    row('r3')!.getBoundingClientRect = () => ({ top: 40, bottom: 80 }) as DOMRect;
    scrollIntoView.mockClear();
    act(() => useSessionStore.getState().select(['r3']));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('a view-only document', () => {
  it('still selects, but offers no edits', () => {
    h.readOnly = true;
    render(<LayerPanel embedded onShowProperties={() => {}} />);
    const r3 = row('r3')!;
    expect(r3.getAttribute('draggable')).toBe('false');
    expect((within(r3).getByTitle('Hide') as HTMLButtonElement).disabled).toBe(true);
    expect((within(r3).getByTitle('Lock') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(r3);
    expect([...useSessionStore.getState().selectedIds]).toEqual(['r3']);
    fireEvent.contextMenu(r3);
    const menu = document.querySelector('.layer-context-menu') as HTMLElement;
    expect(within(menu).getAllByRole('button').map((b) => b.textContent)).toEqual(['Show properties']);
  });

  it('opens no menu when it has nothing to offer', () => {
    h.readOnly = true;
    render(<LayerPanel embedded />);
    fireEvent.contextMenu(row('r3')!);
    expect(document.querySelector('.layer-context-menu')).toBeNull();
  });
});

describe('Show properties', () => {
  it('is offered beside Properties, and selects the row’s shape before switching', () => {
    const onShowProperties = vi.fn();
    render(<LayerPanel embedded onShowProperties={onShowProperties} />);
    fireEvent.contextMenu(row('r3')!);
    fireEvent.click(screen.getByRole('button', { name: 'Show properties' }));
    expect([...useSessionStore.getState().selectedIds]).toEqual(['r3']);
    expect(onShowProperties).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.layer-context-menu')).toBeNull();
  });

  it('keeps a selection the row is part of whole', () => {
    act(() => useSessionStore.getState().select(['r3', 'r4']));
    render(<LayerPanel embedded onShowProperties={() => {}} />);
    fireEvent.contextMenu(row('r4')!);
    fireEvent.click(screen.getByRole('button', { name: 'Show properties' }));
    expect([...useSessionStore.getState().selectedIds].sort()).toEqual(['r3', 'r4']);
  });

  it('is not offered without a Properties tab beside it', () => {
    render(<LayerPanel embedded />);
    fireEvent.contextMenu(row('r3')!);
    expect(screen.queryByRole('button', { name: 'Show properties' })).toBeNull();
  });
});

it('doesn’t re-render when a shape only moves, but does when its label changes', () => {
  const onRender = vi.fn();
  render(
    <Profiler id="layers" onRender={onRender}>
      <LayerPanel embedded />
    </Profiler>,
  );
  onRender.mockClear();
  act(() => useDocumentStore.getState().updateShape('r3', { x: 240, y: 80, width: 30 }));
  expect(onRender).not.toHaveBeenCalled();
  act(() => useDocumentStore.getState().updateShape('r3', { label: 'Renamed' } as Partial<RectangleShape>));
  expect(onRender).toHaveBeenCalled();
  expect(row('r3')!.textContent).toContain('Renamed');
});

describe('the floating panel', () => {
  it('opens for "Show layers" asked after it mounted', () => {
    const { container } = render(<LayerPanel />);
    expect(container.querySelector('.layer-panel.collapsed')).not.toBeNull();
    act(() => useSessionStore.getState().requestSidePanel('layers'));
    expect(container.querySelector('.layer-panel.collapsed')).toBeNull();
    expect(row('r3')).not.toBeNull();
  });

  it('takes a request from before it mounted for old news', () => {
    act(() => useSessionStore.getState().requestSidePanel('layers'));
    const { container } = render(<LayerPanel />);
    expect(container.querySelector('.layer-panel.collapsed')).not.toBeNull();
  });
});
