/**
 * Only shapes that take a label open a label editor (Shape Library Quality
 * Review, the light-theme pass). A double-click opens the inline editor on any
 * shape whose handler offers a label edit target (JP-102); library shapes
 * offered one whatever their metadata said. So a double-click on an initial
 * node, a fork bar or a destruction mark opened "Enter label...", and the name
 * then sat across the glyph. Those shapes declare no label.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import { erdShapes } from './erdShapes';
import { flowchartShapes } from './flowchartShapes';
import { sequenceDiagramShapes } from './sequenceDiagramShapes';
import { umlClassShapes } from './umlClassShapes';
import { umlUseCaseShapes } from './umlUseCaseShapes';

const all = [
  ...activityDiagramShapes,
  ...erdShapes,
  ...flowchartShapes,
  ...sequenceDiagramShapes,
  ...umlClassShapes,
  ...umlUseCaseShapes,
];

const editTarget = (type: string) => {
  const definition = all.find((d) => d.type === type)!;
  const handler = createLibraryShapeHandler(definition);
  return handler.getLabelEditTarget!({ ...handler.create(new Vec2(0, 0), 'x'), label: 'Name' });
};

describe('a double-click opens a label editor only on a shape that takes a label', () => {
  const noLabel = all.filter((d) => d.metadata.supportsLabel === false);
  const standardLabel = all.filter((d) => d.metadata.supportsLabel !== false && !d.customLabelRendering);

  it('covers the glyph nodes', () => {
    const types = noLabel.map((d) => d.type);
    for (const type of ['activity-initial', 'activity-final', 'activity-fork-join', 'seq-destruction', 'seq-activation']) {
      expect(types).toContain(type);
    }
  });

  it.each(noLabel.map((d) => d.type))('%s takes no label: no editor', (type) => {
    expect(editTarget(type)).toBeNull();
  });

  it.each(standardLabel.map((d) => d.type))('%s takes a label: the editor opens', (type) => {
    expect(editTarget(type)).not.toBeNull();
  });
});
