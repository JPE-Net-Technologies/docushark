/**
 * The Properties panel shows what a shape is drawn with while a property has no
 * value of its own: its text colour, and every other property's default. A class or an entity draws its text to read on its fill, as
 * an Automatic colour does, yet its Text Color read "none", and once a colour
 * was picked there was no way back to Automatic. A shape that draws its name on
 * its fill (an action, a lifeline) showed black in the label's Color whatever
 * the text was drawn in, and so did a standard label, which is drawn in the
 * outline's colour. A swimlane's header and separators, drawn in their
 * declared defaults, read "none", and the selects and checkboxes of a new shape
 * were blank or unticked: a fragment drawn as a loop with dividers showed no
 * type and dividers off. Real panel and stores.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Vec2 } from '../math/Vec2';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { createLibraryShapeHandler } from '../shapes/library/LibraryShapeHandler';
import { activityDiagramShapes } from '../shapes/library/activityDiagramShapes';
import { erdShapes } from '../shapes/library/erdShapes';
import { flowchartShapes } from '../shapes/library/flowchartShapes';
import { sequenceDiagramShapes } from '../shapes/library/sequenceDiagramShapes';
import { umlClassShapes } from '../shapes/library/umlClassShapes';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import type { LibraryShape, Shape } from '../shapes/Shape';

const DEFINITIONS = [...activityDiagramShapes, ...erdShapes, ...flowchartShapes, ...sequenceDiagramShapes, ...umlClassShapes];

/**
 * A `type` shape as the library makes it, with `extra` on top. `labelColor:
 * undefined` removes the colour: a shape with none of its own (an older
 * document, or one written without it).
 */
function make(
  type: string,
  extra: { labelColor?: string | undefined; stroke?: string; customProperties?: Record<string, unknown> } = {},
): Shape {
  const definition = DEFINITIONS.find((d) => d.type === type)!;
  if (!shapeRegistry.hasHandler(type)) {
    shapeRegistry.register(type, createLibraryShapeHandler(definition), definition.metadata);
  }
  const made: Record<string, unknown> = { ...shapeRegistry.getHandler(type).create(new Vec2(0, 0), 's'), ...extra };
  if (made['labelColor'] === undefined) delete made['labelColor'];
  return made as unknown as Shape;
}

function show(drawn: Shape) {
  useDocumentStore.getState().addShape(drawn);
  act(() => useSessionStore.getState().select([drawn.id]));
  render(<PropertyPanel />);
}

/** The colour control labelled `label`: its swatch, and what it reads ("Auto", a colour, or "none"). */
function control(label: string) {
  const swatch = screen.getByRole('button', { name: `Open ${label.toLowerCase()} picker` });
  const reads = swatch.parentElement!.querySelector('.compact-color-hex-input')!.textContent;
  return { swatch, reads };
}

/** The checkbox labelled `label`. */
const checkbox = (label: string) =>
  screen.getByText(label, { selector: 'label' }).parentElement!.querySelector('input[type="checkbox"]') as HTMLInputElement;

const stored = () => (useDocumentStore.getState().shapes['s'] as LibraryShape).labelColor;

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

describe.each(['uml-class', 'uml-interface', 'erd-entity', 'erd-weak-entity'])('%s: Text Color', (type) => {
  it('reads Auto while the shape has no colour of its own, which is how its text is drawn', () => {
    show(make(type, { labelColor: undefined }));
    expect(control('Text Color').reads).toBe('Auto');
  });

  it('offers Automatic, already chosen', () => {
    show(make(type, { labelColor: undefined }));
    fireEvent.click(control('Text Color').swatch);
    expect(screen.getByRole('button', { name: 'Automatic' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('goes back to Automatic after a colour was picked', () => {
    show(make(type, { labelColor: '#ff0000' }));
    expect(control('Text Color').reads).toBe('#ff0000');
    fireEvent.click(control('Text Color').swatch);
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    expect(stored()).toBe('auto');
    expect(control('Text Color').reads).toBe('Auto');
  });
});

describe("the label's Color, while the shape has no colour of its own", () => {
  it.each(['activity-action', 'activity-object', 'activity-parameter', 'seq-lifeline', 'seq-continuation'])(
    '%s draws its name to read on its fill: Auto',
    (type) => {
      show(make(type, { labelColor: undefined, stroke: '#123456' }));
      expect(control('Color').reads).toBe('Auto');
    },
  );

  it.each(['diamond', 'terminator'])('%s, a standard label, is drawn in the outline colour: shows it', (type) => {
    show(make(type, { labelColor: undefined, stroke: '#123456' }));
    expect(control('Color').reads).toBe('#123456');
  });

  it.each(['activity-accept-event', 'seq-actor'])('%s draws its name beside itself, in the outline colour: shows it', (type) => {
    show(make(type, { labelColor: undefined, stroke: '#123456' }));
    expect(control('Color').reads).toBe('#123456');
  });
});

describe('a swimlane with no colours of its own', () => {
  /** A swimlane whose stored properties leave its colours unset (an older document, or one written without them). */
  function lane(): Shape {
    const made = make('activity-swimlane') as LibraryShape;
    const { headerBackground: _h, separatorColor: _s, ...rest } = (made.customProperties ?? {}) as Record<string, unknown>;
    return { ...made, customProperties: rest } as Shape;
  }

  it('shows the header and separator colours it is drawn with', () => {
    show(lane());
    expect(control('Header Color').reads).toBe('#e0e0e0');
    expect(control('Separator Color').reads).toBe('#000000');
  });

  it('shows a colour of its own as it is', () => {
    const made = lane() as LibraryShape;
    show({ ...made, customProperties: { ...made.customProperties, headerBackground: '#ffeedd' } } as Shape);
    expect(control('Header Color').reads).toBe('#ffeedd');
  });
});

describe('selects and checkboxes, while the shape has none of its own', () => {
  it('a fragment: drawn as a loop with dividers', () => {
    show(make('seq-fragment'));
    expect(screen.getByRole('button', { name: 'Fragment Type: Loop' })).toBeTruthy();
    expect(checkbox('Show Operand Dividers').checked).toBe(true);
  });

  it('a lifeline: drawn with an object head', () => {
    show(make('seq-lifeline'));
    expect(screen.getByRole('button', { name: 'Head Type: Object (default)' })).toBeTruthy();
  });

  it('a swimlane: drawn in columns, as dimension partitions', () => {
    show(make('activity-swimlane'));
    expect(screen.getByRole('button', { name: 'Orientation: Horizontal (columns)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Partition Type: Dimension (internal)' })).toBeTruthy();
  });

  it.each([
    ['simple', false],
    ['callBehavior', true],
    ['callOperation', false],
  ])('an action of type %s shows the rake as drawn: %s', (actionType, rake) => {
    show(make('activity-action', { customProperties: { actionType } }));
    expect(checkbox('Show Rake Symbol').checked).toBe(rake);
  });

  it('an action with no type is a simple action, without the rake', () => {
    show(make('activity-action'));
    expect(screen.getByRole('button', { name: 'Action Type: Simple Action' })).toBeTruthy();
    expect(checkbox('Show Rake Symbol').checked).toBe(false);
  });

  it('a value of its own is shown as it is', () => {
    show(make('activity-action', { customProperties: { actionType: 'callBehavior', showRake: false } }));
    expect(checkbox('Show Rake Symbol').checked).toBe(false);
  });
});

describe('a colour of its own', () => {
  it.each([
    ['activity-action', 'Color'],
    ['diamond', 'Color'],
    ['uml-class', 'Text Color'],
  ])('%s shows it as it is', (type, label) => {
    show(make(type, { labelColor: '#00aa00', stroke: '#123456' }));
    expect(control(label).reads).toBe('#00aa00');
  });

  it.each([
    ['activity-action', 'Color'],
    ['diamond', 'Color'],
  ])('%s: Automatic stays Automatic', (type, label) => {
    show(make(type, { labelColor: 'auto', stroke: '#123456' }));
    expect(control(label).reads).toBe('Auto');
  });
});
