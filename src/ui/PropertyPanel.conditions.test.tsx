/**
 * A property that applies only to some shapes of a type is offered only on
 * those (`PropertyDefinition.condition`, which the panel ignored until now).
 * An action offered Behavior Name, Operation Name and Show Rake Symbol whatever
 * its type, though each changes only one type: a simple action's Show Rake
 * could be ticked and nothing happened. Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { activityDiagramShapes } from '../shapes/library/activityDiagramShapes';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { Shape } from '../shapes/Shape';

const definition = activityDiagramShapes.find((d) => d.type === 'activity-action')!;

function showAction(customProperties: Record<string, unknown> = {}) {
  if (!shapeRegistry.hasHandler(definition.type)) {
    shapeRegistry.register(definition.type, createLibraryShapeHandler(definition), definition.metadata);
  }
  const made = { ...shapeRegistry.getHandler(definition.type).create(new Vec2(0, 0), 'a'), customProperties } as Shape;
  useDocumentStore.getState().addShape(made);
  act(() => useSessionStore.getState().select(['a']));
  render(<PropertyPanel />);
}

const FIELDS = ['Behavior Name', 'Operation Name', 'Show Rake Symbol'];
const offered = () => FIELDS.filter((label) => screen.queryByText(label, { selector: 'label' }));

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

describe("an action's fields follow its type", () => {
  it.each([
    [{}, []],
    [{ actionType: 'simple' }, []],
    [{ actionType: 'callBehavior' }, ['Behavior Name', 'Show Rake Symbol']],
    [{ actionType: 'callOperation' }, ['Operation Name']],
  ])('%o offers %o', (props, fields) => {
    showAction(props);
    expect(offered()).toEqual(fields);
  });

  it('changing the type in the panel brings its fields', () => {
    showAction();
    expect(offered()).toEqual([]);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Action Type: Simple Action' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Call Behavior' }));
    expect(offered()).toEqual(['Behavior Name', 'Show Rake Symbol']);
  });

  it('a field the type hides keeps its value', () => {
    showAction({ actionType: 'simple', behaviorName: 'Charge card' });
    expect(offered()).toEqual([]);
    expect((useDocumentStore.getState().shapes['a'] as { customProperties: Record<string, unknown> }).customProperties['behaviorName']).toBe('Charge card');
  });
});
