/**
 * New shapes' labels start Automatic (DSK-30), so a label on a dark fill is
 * readable without anyone asking for it. The default lives in the handlers'
 * `create()`; the drawing tools make their shapes through it, at the dragged
 * size. Each drawn shape is pinned whole, so the label colour is the only
 * thing the tools' move to `create()` changed.
 */
import { describe, expect, it } from 'vitest';
import { RectangleTool } from './RectangleTool';
import { EllipseTool } from './EllipseTool';
import { LibraryShapeTool } from './LibraryShapeTool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import { preResolveAutoColors } from '../ContrastResolver';
import { Vec2 } from '../../math/Vec2';
import type { LibraryShape, RectangleShape, Shape } from '../../shapes/Shape';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { RecordedPath } from '../../shapes/path/RecordedPath';
import { createLibraryShapeHandler } from '../../shapes/library/LibraryShapeHandler';
import { createStandardAnchors, type LibraryShapeDefinition } from '../../shapes/library/ShapeLibraryTypes';

function context() {
  const added: Shape[] = [];
  const ctx = {
    setCursor: () => {},
    setIsInteracting: () => {},
    requestRender: () => {},
    pushHistory: () => {},
    addShape: (shape: Shape) => added.push(shape),
    spatialIndex: { insert: () => {} },
    select: () => {},
    setActiveTool: () => {},
  } as unknown as ToolContext;
  return { ctx, added };
}

const pointer = (x: number, y: number) =>
  ({
    screenPoint: new Vec2(x, y), worldPoint: new Vec2(x, y), button: 'left',
    modifiers: { shift: false, ctrl: false, alt: false, meta: false }, pressure: 0.5, pointerId: 1, isPrimary: true,
  }) as unknown as NormalizedPointerEvent;

/** Drag a tool from (10, 20) to (130, 100) and return the one shape it made. */
function drag(tool: RectangleTool | EllipseTool | LibraryShapeTool): Shape {
  const { ctx, added } = context();
  tool.onPointerDown(pointer(10, 20), ctx);
  tool.onPointerMove(pointer(130, 100), ctx);
  tool.onPointerUp(pointer(130, 100), ctx);
  expect(added).toHaveLength(1);
  return added[0]!;
}

/** The style every new shape starts with (DEFAULT_SHAPE_STYLE). */
const STYLE = { rotation: 0, opacity: 1, locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2 };

function libraryDefinition(type: string, extra: Partial<LibraryShapeDefinition> = {}): LibraryShapeDefinition {
  const definition: LibraryShapeDefinition = {
    type,
    metadata: {
      type, name: type, category: 'flowchart', icon: '',
      properties: [], supportsLabel: true, supportsIcon: false,
      defaultWidth: 50, defaultHeight: 50,
    },
    pathBuilder: () => new RecordedPath(),
    anchors: createStandardAnchors(),
    ...extra,
  };
  shapeRegistry.register(type, createLibraryShapeHandler(definition), definition.metadata);
  return definition;
}

describe('shapes drawn with the tools start with an Automatic label (DSK-30)', () => {
  it('rectangle', () => {
    expect(drag(new RectangleTool())).toEqual({
      id: expect.any(String), type: 'rectangle', x: 70, y: 60, width: 120, height: 80,
      cornerRadius: 0, ...STYLE, labelColor: 'auto',
    });
  });

  it('ellipse', () => {
    expect(drag(new EllipseTool())).toEqual({
      id: expect.any(String), type: 'ellipse', x: 70, y: 60, radiusX: 60, radiusY: 40,
      ...STYLE, labelColor: 'auto',
    });
  });

  it('library shape', () => {
    expect(drag(new LibraryShapeTool(libraryDefinition('test-box')))).toEqual({
      id: expect.any(String), type: 'test-box', x: 70, y: 60, width: 120, height: 80,
      ...STYLE, labelColor: 'auto',
    });
  });

  it('a library shape that draws its own label keeps its own default', () => {
    const shape = drag(new LibraryShapeTool(libraryDefinition('test-own-label', { customLabelRendering: true })));
    expect(shape).toEqual({
      id: expect.any(String), type: 'test-own-label', x: 70, y: 60, width: 120, height: 80, ...STYLE,
    });
    expect(shape as LibraryShape).not.toHaveProperty('labelColor');
  });
});

describe('the acceptance: a drawn rectangle reads on any fill (DSK-30)', () => {
  /** The label colour the live pre-pass gives a drawn rectangle on a white page. */
  function labelOn(fill?: string): string | undefined {
    const drawn = drag(new RectangleTool()) as RectangleShape;
    const shape: RectangleShape = { ...drawn, label: 'API', ...(fill ? { fill } : {}) };
    return (preResolveAutoColors({ [shape.id]: shape }, [shape.id], '#ffffff')[shape.id] as RectangleShape).labelColor;
  }

  it('white on a dark fill', () => {
    expect(labelOn('#111827')).toBe('#ffffff');
  });

  it('black on the default blue (contrast 6.3:1, where white would be 3.3:1)', () => {
    expect(labelOn()).toBe('#000000');
  });

  it('black on a light fill', () => {
    expect(labelOn('#fef3c7')).toBe('#000000');
  });
});
