/**
 * draw.io's shapes, and the shapes drawn for them. A cell names its shape with
 * `shape=…`, or with the first word of its style.
 */

export interface LibraryMatch {
  type: string;
  customProperties?: Record<string, unknown>;
}

const TRIANGLE: LibraryMatch = { type: 'polygon', customProperties: { sides: 3 } };
const TRAPEZOID: LibraryMatch = { type: 'trapezoid', customProperties: { wide: 'bottom' } };
const TRAPEZOID_TOP: LibraryMatch = { type: 'trapezoid', customProperties: { wide: 'top' } };

/** By name: the General and Advanced palettes, then Flowchart's (`mxgraph.flowchart.…`). */
const SHAPES: Record<string, LibraryMatch> = {
  cylinder: { type: 'cylinder' },
  cylinder2: { type: 'cylinder' },
  cylinder3: { type: 'cylinder' },
  hexagon: { type: 'preparation' },
  process: { type: 'predefined-process' },
  document: { type: 'document' },
  cloud: { type: 'cloud' },
  parallelogram: { type: 'data' },
  trapezoid: TRAPEZOID,
  triangle: TRIANGLE,
  callout: { type: 'callout' },
  note: { type: 'uml-note' },
  note2: { type: 'uml-note' },
  umlActor: { type: 'actor' },
  actor: { type: 'actor' },
  manualInput: { type: 'manual-input' },
  offPageConnector: { type: 'off-page-connector' },
  rhombus: { type: 'diamond' },

  'mxgraph.flowchart.decision': { type: 'diamond' },
  'mxgraph.flowchart.terminator': { type: 'terminator' },
  'mxgraph.flowchart.document': { type: 'document' },
  'mxgraph.flowchart.document2': { type: 'document' },
  'mxgraph.flowchart.multi-document': { type: 'document' },
  'mxgraph.flowchart.data': { type: 'data' },
  'mxgraph.flowchart.database': { type: 'cylinder' },
  'mxgraph.flowchart.direct_data': { type: 'queue' },
  'mxgraph.flowchart.manual_input': { type: 'manual-input' },
  'mxgraph.flowchart.manual_operation': TRAPEZOID_TOP,
  'mxgraph.flowchart.preparation': { type: 'preparation' },
  'mxgraph.flowchart.predefined_process': { type: 'predefined-process' },
  'mxgraph.flowchart.on-page_reference': { type: 'connector-circle' },
  'mxgraph.flowchart.off-page_reference': { type: 'off-page-connector' },
  'mxgraph.flowchart.extract_or_measurement': TRIANGLE,
};

/** Shapes drawn as the ellipse or the rectangle that comes next in the importer: neither is left out. */
export const ELLIPSES = new Set(['ellipse', 'doubleEllipse', 'mxgraph.flowchart.start_1', 'mxgraph.flowchart.start_2']);
export const BOXES = new Set(['rectangle', 'mxgraph.flowchart.process']);

/** Where a block arrow points: draw.io turns one with `direction`, and may mirror it after. */
function arrowDirection(props: Record<string, string>): string {
  const turned = { south: 'down', west: 'left', north: 'up' }[props['direction'] ?? ''] ?? 'right';
  const upright = turned === 'up' || turned === 'down';
  const mirrored = { right: 'left', left: 'right', up: 'down', down: 'up' }[turned]!;
  return props[upright ? 'flipV' : 'flipH'] === '1' ? mirrored : turned;
}

/** The library shape for a draw.io cell, if there is one. */
export function drawioLibraryShape(name: string | null, props: Record<string, string>): LibraryMatch | null {
  if (!name || BOXES.has(name)) {
    // Fully rounded ends: draw.io has no terminator of its own in General. The
    // size is a percentage, unless it says otherwise.
    const pill = props['rounded'] === '1' && props['absoluteArcSize'] !== '1' && Number(props['arcSize']) >= 50;
    return pill ? { type: 'terminator' } : null;
  }
  if (name === 'singleArrow' || name === 'doubleArrow') {
    const direction = arrowDirection(props);
    const both = direction === 'up' || direction === 'down' ? 'up-down' : 'left-right';
    return { type: 'block-arrow', customProperties: { direction: name === 'doubleArrow' ? both : direction } };
  }
  return SHAPES[name] ?? null;
}
