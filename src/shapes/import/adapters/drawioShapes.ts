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
  singleArrow: { type: 'block-arrow', customProperties: { direction: 'right' } },
  doubleArrow: { type: 'block-arrow', customProperties: { direction: 'left-right' } },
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

/** The library shape for a draw.io cell, if there is one. */
export function drawioLibraryShape(name: string | null, props: Record<string, string>): LibraryMatch | null {
  // Fully rounded ends: draw.io has no terminator of its own in General.
  if (!name || BOXES.has(name)) return props['rounded'] === '1' && Number(props['arcSize']) >= 50 ? { type: 'terminator' } : null;
  return SHAPES[name] ?? null;
}
