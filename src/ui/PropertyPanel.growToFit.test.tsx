/**
 * Classes and entities grow to fit their members as they're edited in the
 * Properties panel (DSK-300). A class used to keep its size whatever it held:
 * members past a compartment's end weren't drawn, and long ones ran past the
 * right edge. The members and the size are written in one step, so one undo
 * puts both back. Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { erdEntityShape } from '../shapes/library/erdShapes';
import { umlClassShape } from '../shapes/library/umlClassShapes';
import { seqContinuationShape, seqLifelineShape, seqTimeConstraintShape } from '../shapes/library/sequenceDiagramShapes';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { LibraryShape, Shape } from '../shapes/Shape';
import type { LibraryShapeDefinition } from '../shapes/library/ShapeLibraryTypes';

const current = () => useDocumentStore.getState().shapes['s'] as LibraryShape;
const later = (ms = 1000) => vi.setSystemTime(Date.now() + ms);
const undo = () => act(() => useHistoryStore.getState().undo());
const left = () => current().x - current().width / 2;
const top = () => current().y - current().height / 2;

/** A shape of `definition` as a tool draws one (a recorded step, then the shape), shown in the panel. */
function drawAndShow(definition: LibraryShapeDefinition, size: { width: number; height: number; label?: string }) {
  if (!shapeRegistry.hasHandler(definition.type)) {
    shapeRegistry.register(definition.type, createLibraryShapeHandler(definition), definition.metadata);
  }
  const made = shapeRegistry.getHandler(definition.type).create(new Vec2(200, 100), 's');
  useHistoryStore.getState().push('Create shape');
  useDocumentStore.getState().addShape({ ...made, ...size } as Shape);
  later();
  act(() => useSessionStore.getState().select(['s']));
  render(<PropertyPanel />);
}

/** Click the button that reads `text`, as a separate step. */
function click(text: string) {
  fireEvent.click(screen.getByRole('button', { name: text }));
  later();
}

let clock = Date.parse('2026-12-03T00:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock += 3_600_000;
  vi.setSystemTime(clock);
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  act(() => useSessionStore.getState().clearSelection());
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
  later();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a class', () => {
  it('grows once its attributes no longer fit, and one undo puts back both', () => {
    drawAndShow(umlClassShape, { width: 160, height: 120 });
    const [x0, y0] = [left(), top()];
    for (let i = 0; i < 4; i++) click('+ Add Attribute');
    // Four rows fit the new class's 120px.
    expect(current().height).toBe(120);
    click('+ Add Attribute');
    expect(current().height).toBeGreaterThan(120);
    expect([left(), top()]).toEqual([x0, y0]);
    undo();
    expect(current().height).toBe(120);
    expect((current().customProperties as { attributes: unknown[] }).attributes).toHaveLength(4);
  });

  it('widens for a long member name, from its left edge', () => {
    drawAndShow(umlClassShape, { width: 160, height: 120 });
    click('+ Add Method');
    const x0 = left();
    fireEvent.change(document.querySelector('.uml-member-name')!, { target: { value: 'recalculateShippingTotals(order, region)' } });
    expect(current().width).toBeGreaterThan(160);
    expect(left()).toBe(x0);
  });

  it('keeps a size someone chose when a member is added', () => {
    drawAndShow(umlClassShape, { width: 320, height: 400 });
    click('+ Add Attribute');
    click('+ Add Method');
    expect([current().width, current().height]).toEqual([320, 400]);
  });
});

describe('an entity', () => {
  it('grows once its attributes no longer fit', () => {
    drawAndShow(erdEntityShape, { width: 140, height: 100 });
    const [x0, y0] = [left(), top()];
    for (let i = 0; i < 2; i++) click('+ Add Attribute');
    expect(current().height).toBe(100);
    click('+ Add Attribute');
    expect(current().height).toBeGreaterThan(100);
    expect([left(), top()]).toEqual([x0, y0]);
  });
});

describe('a lifeline, a time constraint and a continuation', () => {
  const LONG = 'OrderFulfilmentService';

  it('a lifeline widens about its line for a long name, then its type, keeping its length; one undo each', () => {
    drawAndShow(seqLifelineShape, { width: 100, height: 300 });
    const x0 = current().x;
    fireEvent.change(screen.getByPlaceholderText('Enter label...'), { target: { value: LONG } });
    later();
    expect(current().width).toBeGreaterThan(100);
    expect([current().x, current().height]).toEqual([x0, 300]);
    const named = current().width;
    fireEvent.change(screen.getByPlaceholderText('ClassName'), { target: { value: 'FulfilmentCoordinatorImplementation' } });
    later();
    expect(current().width).toBeGreaterThan(named);
    expect(current().x).toBe(x0);
    undo();
    expect(current().width).toBe(named);
    expect((current().customProperties as { objectType?: string } | undefined)?.objectType ?? '').toBe('');
  });

  it("keeps an older lifeline's size when only its fill changes", () => {
    // Drawn before names widened their box: narrower than its name.
    drawAndShow(seqLifelineShape, { width: 100, height: 300, label: LONG });
    // The Fill in the Appearance section (the quick bar has its own).
    const appearance = document.getElementById('section-content-appearance')!;
    fireEvent.click(within(appearance).getByRole('button', { name: 'Open fill picker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    expect(current().fill).toBe('auto');
    expect(current().width).toBe(100);
  });

  it('a time constraint widens for its expression, about its centre', () => {
    drawAndShow(seqTimeConstraintShape, { width: 60, height: 20 });
    const x0 = current().x;
    fireEvent.change(screen.getByPlaceholderText('5'), { target: { value: '2500000' } });
    expect(current().width).toBeGreaterThan(60);
    expect([current().x, current().height]).toEqual([x0, 20]);
  });

  it('a continuation widens for its label, about its centre', () => {
    drawAndShow(seqContinuationShape, { width: 100, height: 30 });
    const x0 = current().x;
    fireEvent.change(screen.getByPlaceholderText('continue'), { target: { value: 'awaiting payment approval' } });
    expect(current().width).toBeGreaterThan(100);
    expect([current().x, current().height]).toEqual([x0, 30]);
  });
});
