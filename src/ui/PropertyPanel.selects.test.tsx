/**
 * The Properties panel's choices are the app's own controls (DSK-93): connector
 * routing is a segmented radio like the connector type beside it, and every
 * select is the themed RichSelect, named with its setting and current choice.
 * Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '../shapes/Connector';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { ConnectorShape, Shape } from '../shapes/Shape';

function connector(extra: Partial<ConnectorShape> = {}): Shape {
  return {
    id: 'c',
    type: 'connector',
    x: 0,
    y: 0,
    x2: 400,
    y2: 0,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: null,
    stroke: '#333',
    strokeWidth: 2,
    startShapeId: null,
    endShapeId: null,
    startAnchor: 'center',
    endAnchor: 'center',
    startArrow: false,
    endArrow: true,
    routingMode: 'orthogonal',
    waypoints: [{ x: 200, y: 50 }],
    ...extra,
  } as unknown as Shape;
}

const shape = () => useDocumentStore.getState().shapes['c'] as ConnectorShape;

function show(drawn: Shape) {
  useDocumentStore.getState().addShape(drawn);
  act(() => useSessionStore.getState().select([drawn.id]));
  render(<PropertyPanel />);
}

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
});

afterEach(() => {
  cleanup();
  act(() => useSessionStore.getState().clearSelection());
});

describe('connector routing (DSK-93)', () => {
  it('is a radio group of its three modes, showing the current one', () => {
    show(connector());
    const routing = screen.getByRole('radiogroup', { name: 'Routing' });
    const radios = within(routing).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['Straight', 'Orthogonal', 'Curved']);
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
  });

  it('clears the waypoints when made straight, as the select did', () => {
    show(connector());
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Routing' })).getByRole('radio', { name: /Straight/ }));
    expect(shape().routingMode).toBe('straight');
    expect(shape().waypoints).toEqual([]);
  });

  it('keeps the waypoints when made curved', () => {
    show(connector());
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Routing' })).getByRole('radio', { name: /Curved/ }));
    expect(shape().routingMode).toBe('curved');
    expect(shape().waypoints).toEqual([{ x: 200, y: 50 }]);
  });
});

describe('the panel’s selects (DSK-93)', () => {
  it('set a connector’s line style from the app’s own select', () => {
    show(connector());
    const lineStyle = screen.getByRole('button', { name: 'Line Style: Solid' });
    fireEvent.keyDown(lineStyle, { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Dashed' }));
    expect(shape().lineStyle).toBe('dashed');
    expect(screen.getByRole('button', { name: 'Line Style: Dashed' })).toBeTruthy();
  });

  it('set an arrowhead, keeping the legacy flag in step', () => {
    show(connector());
    fireEvent.keyDown(screen.getByRole('button', { name: 'End Arrow: Triangle' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'None' }));
    expect(shape().endArrowStyle).toBe('none');
    expect(shape().endArrow).toBe(false);
  });

  it('set an ERD cardinality', () => {
    show(connector({ connectorType: 'erd' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'End: None (Arrow)' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Zero or Many (o<)' }));
    expect(shape().endCardinality).toBe('zero-many');
  });
});
