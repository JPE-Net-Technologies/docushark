/**
 * The Auto-layout submenu (DSK-298). Radial works from one connected shape (its
 * group goes around it), so the submenu shows for one, with Radial only; top to
 * bottom and left to right need two or more shapes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../engine/Engine', () => ({ hasCanvasClipboard: vi.fn(() => false), requestPasteAt: vi.fn() }));

import { ContextMenu } from './ContextMenu';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { DEFAULT_RECTANGLE, DEFAULT_CONNECTOR, type Shape } from '../shapes/Shape';
import '../shapes/Rectangle';

function node(id: string, x: number, y: number): Shape {
  return { ...DEFAULT_RECTANGLE, id, type: 'rectangle', x, y, width: 100, height: 60 } as Shape;
}

function conn(id: string, from: string, to: string): Shape {
  return {
    ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 0, y2: 0, startShapeId: from, endShapeId: to,
  } as Shape;
}

/** Open the menu, then its Auto-layout submenu; the submenu's item labels, or null without one. */
function autoLayoutItems(): string[] | null {
  render(<ContextMenu x={10} y={10} onClose={vi.fn()} />);
  const opener = screen.queryByText('Auto-layout', { selector: '.context-menu-label' });
  if (!opener) return null;
  fireEvent.click(opener);
  const content = document.querySelector('.context-menu-submenu-content');
  return Array.from(content?.querySelectorAll('.context-menu-label') ?? []).map((el) => el.textContent ?? '');
}

beforeEach(() => {
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  useSessionStore.getState().clearSelection();
});

afterEach(() => {
  cleanup();
});

describe('the Auto-layout submenu', () => {
  it('shows for one connected shape, with Radial only', () => {
    useDocumentStore.getState().addShapes([node('h', 0, 0), node('a', 300, 0), conn('c1', 'h', 'a')]);
    useSessionStore.getState().select(['h']);
    expect(autoLayoutItems()).toEqual(['Radial']);
  });

  it('offers all three with two shapes selected', () => {
    useDocumentStore.getState().addShapes([node('h', 0, 0), node('a', 300, 0), conn('c1', 'h', 'a')]);
    useSessionStore.getState().select(['h', 'a']);
    expect(autoLayoutItems()).toEqual(['Top to bottom', 'Left to right', 'Radial']);
  });

  it("doesn't show for a lone shape", () => {
    useDocumentStore.getState().addShapes([node('x', 0, 0)]);
    useSessionStore.getState().select(['x']);
    expect(autoLayoutItems()).toBeNull();
  });

  it('Radial arranges the group around the selected shape', () => {
    useDocumentStore.getState().addShapes([
      node('h', 0, 0), node('a', 700, 40), node('b', -50, 600), conn('c1', 'h', 'a'), conn('c2', 'b', 'h'),
    ]);
    useSessionStore.getState().select(['h']);
    autoLayoutItems();
    fireEvent.click(screen.getByText('Radial', { selector: '.context-menu-label' }));
    const s = useDocumentStore.getState().shapes;
    expect([s['h']!.x, s['h']!.y]).toEqual([0, 0]);
    const ring = Math.hypot(s['a']!.x, s['a']!.y);
    expect(Math.hypot(s['b']!.x, s['b']!.y)).toBeCloseTo(ring);
  });
});
