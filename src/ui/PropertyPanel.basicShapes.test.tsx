/**
 * The basic shapes' settings in Properties (DSK-237): a polygon's sides, a
 * star's points and inner radius, a block arrow's direction. Real panel and
 * stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { basicShapes } from '../shapes/library/basicShapes';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { LibraryShape, Shape } from '../shapes/Shape';

for (const d of basicShapes) {
  if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
}

const current = () => useDocumentStore.getState().shapes['s'] as LibraryShape;
const setting = (key: string) => (current().customProperties as Record<string, unknown> | undefined)?.[key];

/** A new `type` shape, selected, with the panel showing it. */
function show(type: string) {
  const made = shapeRegistry.getHandler(type).create(new Vec2(0, 0), 's');
  useDocumentStore.getState().addShape(made as Shape);
  act(() => useSessionStore.getState().select(['s']));
  render(<PropertyPanel />);
}

/** Type `value` into the number field labelled `label`, and leave it. */
function typeNumber(label: string, value: string) {
  const row = screen.getByText(label, { selector: 'label' }).closest('.number-input-row')!;
  const input = row.querySelector('input')!;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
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

describe('the basic shapes in Properties', () => {
  it("shows a polygon's sides, 6 to start, and sets them", () => {
    show('polygon');
    const row = screen.getByText('Sides', { selector: 'label' }).closest('.number-input-row')!;
    expect(row.querySelector('input')!.value).toBe('6');
    typeNumber('Sides', '3');
    expect(setting('sides')).toBe(3);
  });

  it("keeps a polygon's sides between 3 and 12", () => {
    show('polygon');
    typeNumber('Sides', '40');
    expect(setting('sides')).toBe(12);
  });

  it("sets a star's points", () => {
    show('star');
    typeNumber('Points', '8');
    expect(setting('points')).toBe(8);
  });

  it("turns a block arrow by its direction", () => {
    show('block-arrow');
    fireEvent.keyDown(screen.getByRole('button', { name: 'Direction: Right' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Up' }));
    expect(setting('direction')).toBe('up');
  });
});
