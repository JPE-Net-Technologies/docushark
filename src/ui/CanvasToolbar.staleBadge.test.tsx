/**
 * DSK-88: the rebuild button shows a dot, and says how many, when a connector
 * leaves its shape on the side facing away from the shape it joins. It checks
 * once the page has been still for a moment, and a rebuild clears it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import '../shapes/Rectangle';
import '../shapes/Connector';
import type { Shape } from '../shapes/Shape';
import { CanvasToolbar } from './CanvasToolbar';
import { useDocumentStore } from '../store/documentStore';
import { STALE_CHECK_DELAY_MS } from './useStaleConnectorCount';

function rect(id: string, x: number, y: number): Shape {
  return {
    id, type: 'rectangle', x, y, width: 80, height: 40, rotation: 0, opacity: 1, locked: false,
    visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
  } as unknown as Shape;
}

const link = {
  id: 'c', type: 'connector', x: 0, y: 0, x2: 0, y2: 0, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: null, stroke: '#000', strokeWidth: 1, startShapeId: 'a', endShapeId: 'b', startAnchor: 'right',
  endAnchor: 'left', startArrow: false, endArrow: true, routingMode: 'orthogonal',
} as unknown as Shape;

function setPage(...shapes: Shape[]) {
  useDocumentStore.setState({
    shapes: Object.fromEntries(shapes.map((s) => [s.id, s])),
    shapeOrder: shapes.map((s) => s.id),
  });
}

const button = () => screen.getByRole('button', { name: /^Rebuild all connector routes/ });
const dot = () => button().querySelector('.toolbar-rebuild-badge');

beforeEach(() => {
  vi.useFakeTimers();
  setPage(rect('a', 0, 0), rect('b', 300, 0), link);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
});

describe('the rebuild button flags connectors facing the wrong way (DSK-88)', () => {
  it('shows nothing while every connector faces its shape', () => {
    render(<CanvasToolbar onRebuildConnectors={() => {}} />);
    expect(dot()).toBeNull();
    expect(button().getAttribute('aria-label')).toBe('Rebuild all connector routes');
  });

  it('shows a dot once the page has been still after a move', () => {
    render(<CanvasToolbar onRebuildConnectors={() => {}} />);
    // Swap the shapes, as a drag would: a's right side now faces away from b.
    act(() => setPage(rect('a', 300, 0), rect('b', 0, 0), link));
    expect(dot()).toBeNull();

    act(() => vi.advanceTimersByTime(STALE_CHECK_DELAY_MS));
    expect(dot()).not.toBeNull();
    expect(button().getAttribute('aria-label')).toBe('Rebuild all connector routes (1 connector faces the wrong way)');
  });

  it('a rebuild turns the connector round and clears the dot', () => {
    setPage(rect('a', 300, 0), rect('b', 0, 0), link);
    render(<CanvasToolbar onRebuildConnectors={() => useDocumentStore.getState().rebuildAllConnectorRoutes()} />);
    expect(dot()).not.toBeNull();

    act(() => button().click());
    act(() => vi.advanceTimersByTime(STALE_CHECK_DELAY_MS));
    expect(dot()).toBeNull();
  });
});
