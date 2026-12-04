/**
 * A pen stroke in Properties (DSK-236): its thickness is the pen's size, kept
 * with its points, and changing it keeps the points. Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import { strokeFromInk, type PenStrokeShape } from '../shapes/PenStroke';
import type { Shape } from '../shapes/Shape';

const current = () => useDocumentStore.getState().shapes['s'] as PenStrokeShape;

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
  const stroke = strokeFromInk(
    [
      { x: 0, y: 0, pressure: 0.5 },
      { x: 40, y: 30, pressure: 0.5 },
    ],
    { id: 's', size: 4, pressure: false },
  );
  useDocumentStore.getState().addShape(stroke as unknown as Shape);
  act(() => useSessionStore.getState().select(['s']));
  render(<PropertyPanel />);
});

afterEach(() => {
  cleanup();
  act(() => useSessionStore.getState().clearSelection());
});

describe('a pen stroke in Properties', () => {
  const thickness = () =>
    screen.getByText('Thickness', { selector: 'label' }).closest('.compact-slider-row')!.querySelector('input')!;

  it("shows the pen's size as its thickness", () => {
    expect(thickness().value).toBe('4');
  });

  it('sets the thickness and keeps the points', () => {
    const points = current().customProperties.points;
    fireEvent.change(thickness(), { target: { value: '10' } });
    expect(current().customProperties.size).toBe(10);
    expect(current().customProperties.points).toEqual(points);
    expect((current() as unknown as Record<string, unknown>)['customProperties.size']).toBeUndefined();
  });
});
