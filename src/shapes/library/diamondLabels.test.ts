/**
 * The diamonds' labels follow their edges and shrink when a word won't fit
 * (shape review finding E): the flowchart decision and the ERD relationship.
 */
import { describe, expect, it } from 'vitest';

import { diamondShape } from './flowchartShapes';
import { erdRelationshipShape } from './erdShapes';
import { DIAMOND_LABEL_SPEC } from '../label/specs';

describe('diamond labels', () => {
  it.each([
    ['the flowchart decision', diamondShape],
    ['the ERD relationship', erdRelationshipShape],
  ])('%s fits its label to the diamond', (_name, definition) => {
    expect(definition.labelSpec).toBe(DIAMOND_LABEL_SPEC);
  });

  it('fits to the diamond, shrinks, and uses the whole shape as its box', () => {
    expect(DIAMOND_LABEL_SPEC.fit).toBe('diamond');
    expect(DIAMOND_LABEL_SPEC.overflow).toBe('squeeze-into');
    expect(DIAMOND_LABEL_SPEC.insetRatio).toEqual({ w: 1, h: 1 });
  });
});
