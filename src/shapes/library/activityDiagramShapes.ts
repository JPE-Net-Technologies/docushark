/**
 * UML Activity Diagram shape definitions.
 *
 * This module defines shapes for creating UML activity diagrams:
 * - Action (rounded rectangle for activities)
 * - Initial node (filled black circle)
 * - Final node (double circle with filled inner)
 * - Flow final (circle with X)
 * - Fork/Join bar (thick horizontal/vertical bar)
 * - Decision/Merge (reuse diamond from flowchart)
 */

import type { LibraryShapeDefinition, CustomRenderFunction, AnchorDefinition, LocalBox, TextMeasure } from './ShapeLibraryTypes';
import { createStandardAnchors } from './ShapeLibraryTypes';
import { createStandardProperties } from '../ShapeMetadata';
import type { PropertyDefinition } from '../ShapeMetadata';
import type { LibraryShape, Handle, Shape } from '../Shape';
import { Vec2 } from '../../math/Vec2';
import { canvasFont } from '../../fonts/canvasFont';
import { RecordedPath } from '../path/RecordedPath';
import { textColorBeside, textColorOn } from '../label/textColor';
import { getContrastColor } from '../../utils/color';
import { UML_BODY, UML_GLYPH } from './umlLook';
import { renderLabel } from '../label/renderLabel';
import { LIBRARY_LABEL_SPEC } from '../label/specs';
import { mergeLabelSpec } from '../label/LabelSpec';

/** A keyword such as «datastore» matches the member text of class shapes (finding F). */
const STEREOTYPE_FONT_SIZE = 11;

// ============================================================================
// Notes beside shapes
// ============================================================================

/**
 * Text a shape draws beside itself, outside its box: an action's conditions, a
 * decision's input, a fork's join specification, a time event's expression, a
 * pin's name. One function per shape places its notes, and both its renderer
 * and its export bounds (`outsideTextBox`) use it, so they can't drift apart.
 */
interface Note {
  text: string;
  /** Font size in px; the family is the canvas font. */
  size: number;
  x: number;
  y: number;
  align: 'left' | 'center';
  baseline: 'top' | 'middle' | 'bottom';
}

/**
 * Draw notes at their natural width. Beside a shape there's no box to fit, and
 * fillText's maxWidth squeezed a longer note into condensed glyphs.
 */
function drawNotes(ctx: CanvasRenderingContext2D, notes: Note[]): void {
  for (const note of notes) {
    ctx.font = `${note.size}px ${canvasFont()}`;
    ctx.textAlign = note.align;
    ctx.textBaseline = note.baseline;
    ctx.fillText(note.text, note.x, note.y);
  }
}

/**
 * A name drawn on a shape's fill (an action's, a signal's, an object's)
 * wraps onto lines, and shrinks only if it still doesn't fit, as a standard
 * label does. These shapes drew it with one `fillText` and a maximum width,
 * which the canvas meets by squeezing the glyphs sideways: "Validate the
 * customer order" came out condensed on one line in a default action with
 * room for two.
 */
const NAME_SPEC = mergeLabelSpec(LIBRARY_LABEL_SPEC, { insetRatio: { w: 1, h: 1 }, overflow: 'squeeze-into' });

/** Draw a shape's name centred in `box` (the shape's own coordinates), wrapped to fit. */
function drawName(
  ctx: CanvasRenderingContext2D,
  shape: LibraryShape,
  text: string,
  box: { cx: number; cy: number; width: number; height: number },
  fontSize: number,
): void {
  renderLabel(ctx, {
    text,
    spec: NAME_SPEC,
    boxWidth: box.width,
    boxHeight: box.height,
    fontSize,
    fontFamily: shape.labelFontFamily,
    color: textColorOn(shape, shape.fill),
    offsetX: box.cx,
    offsetY: box.cy,
  });
}

/** The box the notes take, in the shape's own coordinates; null without notes. */
function notesBox(notes: Note[], measure: TextMeasure): LocalBox | null {
  if (notes.length === 0) return null;
  const boxes = notes.map((note) => {
    const width = measure(note.text, `${note.size}px ${canvasFont()}`);
    const height = note.size * 1.25;
    const minX = note.align === 'center' ? note.x - width / 2 : note.x;
    const minY = note.baseline === 'top' ? note.y : note.baseline === 'bottom' ? note.y - height : note.y - height / 2;
    return { minX, minY, maxX: minX + width, maxY: minY + height };
  });
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY)),
  };
}

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Action type variants for different UML action types.
 */
export type ActionType = 'simple' | 'callBehavior' | 'callOperation';

/**
 * Action custom properties interface.
 */
export interface ActionProperties {
  actionType?: ActionType;
  behaviorName?: string;      // For callBehavior actions
  operationName?: string;     // For callOperation actions
  showRake?: boolean;         // Show rake symbol for callBehavior
  precondition?: string;      // UML precondition constraint
  postcondition?: string;     // UML postcondition constraint
}

/** An action's type: simple unless set. */
function actionTypeOf(shape: Shape): ActionType {
  return ((shape as LibraryShape).customProperties as ActionProperties | undefined)?.actionType || 'simple';
}

/** Whether an action shows the rake while its Show Rake is unset: a call behaviour does. */
function rakeByDefault(shape: Shape): boolean {
  return actionTypeOf(shape) === 'callBehavior';
}

/** The Properties panel offers a field only for the action type it applies to. */
const forCallBehavior = (shape: Shape) => actionTypeOf(shape) === 'callBehavior';
const forCallOperation = (shape: Shape) => actionTypeOf(shape) === 'callOperation';

/**
 * Fork/Join custom properties interface.
 */
export interface ForkJoinProperties {
  joinSpec?: string;          // Join specification condition text
}

// ============================================================================
// Action Shape (Rounded Rectangle)
// ============================================================================

/**
 * Draw rake (trident) symbol for call behavior actions.
 */
function drawRakeSymbol(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, stroke: string): void {
  const hw = size / 2;
  const hh = size / 2;
  const prongs = 3;
  const prongSpacing = size / (prongs + 1);

  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.5;

  // Draw handle (vertical line at bottom)
  ctx.beginPath();
  ctx.moveTo(x, y + hh);
  ctx.lineTo(x, y);
  ctx.stroke();

  // Draw prongs
  for (let i = 1; i <= prongs; i++) {
    const px = x - hw + i * prongSpacing;
    ctx.beginPath();
    ctx.moveTo(px, y);
    ctx.lineTo(px, y - hh);
    ctx.stroke();
  }
}

/**
 * Custom render function for activity action.
 * Rounded rectangle with label centered.
 * Supports call behavior (rake symbol), call operation, and constraints.
 */
const renderAction: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const radius = Math.min(hw, hh) * 0.3;

  // Get custom properties
  const customProps = shape.customProperties as ActionProperties | undefined;
  const actionType = customProps?.actionType || 'simple';
  const behaviorName = customProps?.behaviorName || '';
  const operationName = customProps?.operationName || '';
  // The rake marks a call behaviour: Show Rake draws it, and leaves it room,
  // on a call behaviour only.
  const showRake = actionType === 'callBehavior' && (customProps?.showRake ?? rakeByDefault(shape));
  const precondition = customProps?.precondition || '';
  const postcondition = customProps?.postcondition || '';

  // Draw rounded rectangle
  ctx.beginPath();
  ctx.moveTo(-hw + radius, -hh);
  ctx.lineTo(hw - radius, -hh);
  ctx.arcTo(hw, -hh, hw, -hh + radius, radius);
  ctx.lineTo(hw, hh - radius);
  ctx.arcTo(hw, hh, hw - radius, hh, radius);
  ctx.lineTo(-hw + radius, hh);
  ctx.arcTo(-hw, hh, -hw, hh - radius, radius);
  ctx.lineTo(-hw, -hh + radius);
  ctx.arcTo(-hw, -hh, -hw + radius, -hh, radius);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = shape.strokeWidth || 1;
    ctx.stroke();
  }

  // Draw rake symbol for call behavior actions
  if (showRake) {
    const rakeSize = 14;
    drawRakeSymbol(ctx, hw - rakeSize - 5, hh - rakeSize - 3, rakeSize, stroke || '#000000');
  }

  // Determine label text based on action type
  let labelText = shape.label || '';
  if (actionType === 'callBehavior' && behaviorName) {
    labelText = behaviorName;
  } else if (actionType === 'callOperation' && operationName) {
    labelText = operationName;
  }

  // Draw label
  const fontSize = shape.labelFontSize || 14;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  if (labelText) {
    // Offset label up if we have constraints below
    const hasConstraints = precondition || postcondition;
    const labelY = hasConstraints ? -height * 0.1 : 0;
    const labelMaxWidth = showRake ? width - 40 : width - 20;
    drawName(ctx, shape, labelText, { cx: 0, cy: labelY, width: labelMaxWidth, height: height - 8 - 2 * Math.abs(labelY) }, fontSize);
  }

  // Pre- and postconditions above and below the action, off its fill: they
  // read on what's behind it, and ask for that only when drawn (lazy look).
  const notes = actionNotes(shape);
  if (notes.length > 0) {
    ctx.fillStyle = textColorBeside(shape, stroke);
    drawNotes(ctx, notes);
  }
};

/** An action's «precondition» above it and «postcondition» below it. */
function actionNotes(shape: LibraryShape): Note[] {
  const props = shape.customProperties as ActionProperties | undefined;
  const size = Math.min(10, (shape.labelFontSize || 14) * 0.7);
  const hw = shape.width / 2;
  const hh = shape.height / 2;
  const notes: Note[] = [];
  if (props?.precondition) {
    notes.push({ text: `«precondition» ${props.precondition}`, size, x: -hw + 8, y: -hh - size - 4, align: 'left', baseline: 'top' });
  }
  if (props?.postcondition) {
    notes.push({ text: `«postcondition» ${props.postcondition}`, size, x: -hw + 8, y: hh + size + 4, align: 'left', baseline: 'bottom' });
  }
  return notes;
}

/**
 * Action shape properties with call behavior/operation support.
 */
const actionProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: true }),
  {
    key: 'customProperties.actionType',
    label: 'Action Type',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'simple', label: 'Simple Action' },
      { value: 'callBehavior', label: 'Call Behavior' },
      { value: 'callOperation', label: 'Call Operation' },
    ],
    default: 'simple',
  },
  {
    key: 'customProperties.behaviorName',
    label: 'Behavior Name',
    type: 'string',
    section: 'custom',
    placeholder: 'BehaviorName',
    helpText: 'Name of behavior to invoke (for Call Behavior)',
    condition: forCallBehavior,
  },
  {
    key: 'customProperties.operationName',
    label: 'Operation Name',
    type: 'string',
    section: 'custom',
    placeholder: 'operationName()',
    helpText: 'Operation signature (for Call Operation)',
    condition: forCallOperation,
  },
  {
    key: 'customProperties.showRake',
    label: 'Show Rake Symbol',
    type: 'boolean',
    section: 'custom',
    default: rakeByDefault,
    helpText: 'Show rake (trident) symbol for Call Behavior',
    condition: forCallBehavior,
  },
  {
    key: 'customProperties.precondition',
    label: 'Precondition',
    type: 'string',
    section: 'custom',
    placeholder: 'x > 0',
    helpText: 'UML precondition constraint',
  },
  {
    key: 'customProperties.postcondition',
    label: 'Postcondition',
    type: 'string',
    section: 'custom',
    placeholder: 'result != null',
    helpText: 'UML postcondition constraint',
  },
];

/**
 * Action shape - rounded rectangle for activity nodes.
 */
export const activityActionShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-action',
  metadata: {
    type: 'activity-action',
    name: 'Action',
    category: 'uml-activity',
    icon: '▢',
    properties: actionProperties,
    supportsLabel: true,
    supportsIcon: true,
    defaultWidth: 120,
    defaultHeight: 60,
    description: 'Activity action node with rounded corners',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const radius = Math.min(hw, hh) * 0.3;

    path.moveTo(-hw + radius, -hh);
    path.lineTo(hw - radius, -hh);
    path.arcTo(hw, -hh, hw, -hh + radius, radius);
    path.lineTo(hw, hh - radius);
    path.arcTo(hw, hh, hw - radius, hh, radius);
    path.lineTo(-hw + radius, hh);
    path.arcTo(-hw, hh, -hw, hh - radius, radius);
    path.lineTo(-hw, -hh + radius);
    path.arcTo(-hw, -hh, -hw + radius, -hh, radius);
    path.closePath();

    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderAction,
  outsideTextBox: (shape, measure) => notesBox(actionNotes(shape), measure),
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Initial Node (Filled Circle)
// ============================================================================

/**
 * Custom render function for initial node.
 * Filled black circle.
 */
const renderInitialNode: CustomRenderFunction = (ctx, shape) => {
  const radius = Math.min(shape.width, shape.height) / 2;

  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.fillStyle = shape.stroke || '#000000';
  ctx.fill();
};

/**
 * Initial node - filled black circle (start).
 */
export const activityInitialShape: LibraryShapeDefinition = {
  ...UML_GLYPH,
  type: 'activity-initial',
  metadata: {
    type: 'activity-initial',
    name: 'Initial',
    category: 'uml-activity',
    icon: '●',
    properties: createStandardProperties({}),
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 20,
    defaultHeight: 20,
    aspectRatioLocked: true,
    description: 'Initial node (filled circle) - activity start',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const radius = Math.min(width, height) / 2;
    path.arc(0, 0, radius, 0, Math.PI * 2);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderInitialNode,
  hitTestMode: 'path',
};

// ============================================================================
// Final Node (Double Circle)
// ============================================================================

/**
 * Custom render function for final node.
 * Double circle with filled inner.
 */
const renderFinalNode: CustomRenderFunction = (ctx, shape) => {
  const outerRadius = Math.min(shape.width, shape.height) / 2;
  const innerRadius = outerRadius * 0.6;

  // Outer circle (ring)
  ctx.beginPath();
  ctx.arc(0, 0, outerRadius, 0, Math.PI * 2);
  ctx.strokeStyle = shape.stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 2;
  ctx.stroke();

  // Inner filled circle
  ctx.beginPath();
  ctx.arc(0, 0, innerRadius, 0, Math.PI * 2);
  ctx.fillStyle = shape.stroke || '#000000';
  ctx.fill();
};

/**
 * Final node - double circle with filled inner (end).
 */
export const activityFinalShape: LibraryShapeDefinition = {
  ...UML_GLYPH,
  type: 'activity-final',
  metadata: {
    type: 'activity-final',
    name: 'Final',
    category: 'uml-activity',
    icon: '◉',
    properties: createStandardProperties({}),
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 24,
    defaultHeight: 24,
    aspectRatioLocked: true,
    description: 'Final node (double circle) - activity end',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const radius = Math.min(width, height) / 2;
    path.arc(0, 0, radius, 0, Math.PI * 2);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderFinalNode,
  hitTestMode: 'path',
};

// ============================================================================
// Flow Final Node (Circle with X)
// ============================================================================

/**
 * Custom render function for flow final node.
 * Circle with X inside.
 */
const renderFlowFinalNode: CustomRenderFunction = (ctx, shape) => {
  const radius = Math.min(shape.width, shape.height) / 2;
  const xSize = radius * 0.5;

  // Circle
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.strokeStyle = shape.stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 2;
  ctx.stroke();

  // X inside
  ctx.beginPath();
  ctx.moveTo(-xSize, -xSize);
  ctx.lineTo(xSize, xSize);
  ctx.moveTo(-xSize, xSize);
  ctx.lineTo(xSize, -xSize);
  ctx.stroke();
};

/**
 * Flow final node - circle with X (flow termination).
 */
export const activityFlowFinalShape: LibraryShapeDefinition = {
  ...UML_GLYPH,
  type: 'activity-flow-final',
  metadata: {
    type: 'activity-flow-final',
    name: 'Flow Final',
    category: 'uml-activity',
    icon: '⊗',
    properties: createStandardProperties({}),
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 24,
    defaultHeight: 24,
    aspectRatioLocked: true,
    description: 'Flow final node (circle with X) - flow termination',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const radius = Math.min(width, height) / 2;
    path.arc(0, 0, radius, 0, Math.PI * 2);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderFlowFinalNode,
  hitTestMode: 'path',
};

// ============================================================================
// Fork/Join Bar
// ============================================================================

/**
 * Custom render function for fork/join bar.
 * Thick solid black bar with optional join specification.
 */
const renderForkJoinBar: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke } = shape;
  const hw = width / 2;
  const hh = height / 2;

  ctx.fillStyle = stroke || '#000000';
  ctx.fillRect(-hw, -hh, width, height);

  // The join specification, below a horizontal bar or right of a vertical one.
  const notes = forkJoinNotes(shape);
  if (notes.length > 0) {
    ctx.fillStyle = textColorBeside(shape, '#000000');
    drawNotes(ctx, notes);
  }
};

/** A fork's `{joinSpec = …}`: below a horizontal bar, to the right of a vertical one. */
function forkJoinNotes(shape: LibraryShape): Note[] {
  const joinSpec = (shape.customProperties as ForkJoinProperties | undefined)?.joinSpec || '';
  if (!joinSpec) return [];
  const text = `{joinSpec = ${joinSpec}}`;
  return shape.width > shape.height
    ? [{ text, size: 10, x: 0, y: shape.height / 2 + 4, align: 'center', baseline: 'top' }]
    : [{ text, size: 10, x: shape.width / 2 + 4, y: 0, align: 'left', baseline: 'middle' }];
}

/**
 * Dynamic anchors for fork/join bar - multiple anchors along the bar.
 */
const createForkJoinAnchors = (
  _shape: LibraryShape,
  width: number,
  height: number
): AnchorDefinition[] => {
  const isHorizontal = width > height;
  const anchors: AnchorDefinition[] = [
    { position: 'center', x: () => 0, y: () => 0 },
  ];

  if (isHorizontal) {
    // Horizontal bar - anchors along top and bottom edges
    const numAnchors = 5;
    for (let i = 0; i < numAnchors; i++) {
      const t = (i / (numAnchors - 1)) - 0.5; // -0.5 to 0.5
      anchors.push({
        position: `top-${i}`,
        x: () => t * width,
        y: () => -height / 2,
      });
      anchors.push({
        position: `bottom-${i}`,
        x: () => t * width,
        y: () => height / 2,
      });
    }
  } else {
    // Vertical bar - anchors along left and right edges
    const numAnchors = 5;
    for (let i = 0; i < numAnchors; i++) {
      const t = (i / (numAnchors - 1)) - 0.5;
      anchors.push({
        position: `left-${i}`,
        x: () => -width / 2,
        y: () => t * height,
      });
      anchors.push({
        position: `right-${i}`,
        x: () => width / 2,
        y: () => t * height,
      });
    }
  }

  return anchors;
};

/**
 * Fork/Join bar properties with join specification support.
 */
const forkJoinProperties: PropertyDefinition[] = [
  ...createStandardProperties({}),
  {
    key: 'customProperties.joinSpec',
    label: 'Join Specification',
    type: 'string',
    section: 'custom',
    placeholder: 'and',
    helpText: 'Join condition (e.g., "and", "or", expression)',
  },
];

/**
 * Fork/Join bar - thick solid black bar for concurrent regions.
 */
export const activityForkJoinShape: LibraryShapeDefinition = {
  ...UML_GLYPH,
  type: 'activity-fork-join',
  metadata: {
    type: 'activity-fork-join',
    name: 'Fork/Join',
    category: 'uml-activity',
    icon: '▬',
    properties: forkJoinProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 100,
    defaultHeight: 8,
    description: 'Fork or join bar for concurrent regions',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    path.rect(-hw, -hh, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  dynamicAnchors: createForkJoinAnchors,
  customRender: renderForkJoinBar,
  outsideTextBox: (shape, measure) => notesBox(forkJoinNotes(shape), measure),
  hitTestMode: 'bounds',
};

// ============================================================================
// Send Signal Shape
// ============================================================================

/**
 * Custom render function for send signal.
 * Pentagon pointing right (convex polygon).
 */
const renderSendSignal: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const arrowIndent = width * 0.2;

  ctx.beginPath();
  ctx.moveTo(-hw, -hh);
  ctx.lineTo(hw - arrowIndent, -hh);
  ctx.lineTo(hw, 0);
  ctx.lineTo(hw - arrowIndent, hh);
  ctx.lineTo(-hw, hh);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = shape.strokeWidth || 1;
    ctx.stroke();
  }

  // Draw label
  const label = shape.label || '';
  if (label) {
    const fontSize = shape.labelFontSize || 12;
    ctx.fillStyle = textColorOn(shape, shape.fill);
    ctx.font = `${fontSize}px ${canvasFont()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    drawName(ctx, shape, label, { cx: -arrowIndent / 2, cy: 0, width: width - arrowIndent - 10, height: height - 8 }, fontSize);
  }
};

/**
 * Send signal shape - pentagon pointing right.
 */
export const activitySendSignalShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-send-signal',
  metadata: {
    type: 'activity-send-signal',
    name: 'Send Signal',
    category: 'uml-activity',
    icon: '▷',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 100,
    defaultHeight: 50,
    description: 'Send signal action',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const arrowIndent = width * 0.2;

    path.moveTo(-hw, -hh);
    path.lineTo(hw - arrowIndent, -hh);
    path.lineTo(hw, 0);
    path.lineTo(hw - arrowIndent, hh);
    path.lineTo(-hw, hh);
    path.closePath();

    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderSendSignal,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Receive Signal Shape
// ============================================================================

/**
 * Custom render function for receive signal.
 * Concave pentagon (notched rectangle).
 */
const renderReceiveSignal: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const notchIndent = width * 0.15;

  ctx.beginPath();
  ctx.moveTo(-hw + notchIndent, -hh);
  ctx.lineTo(hw, -hh);
  ctx.lineTo(hw, hh);
  ctx.lineTo(-hw + notchIndent, hh);
  ctx.lineTo(-hw, 0);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = shape.strokeWidth || 1;
    ctx.stroke();
  }

  // Draw label
  const label = shape.label || '';
  if (label) {
    const fontSize = shape.labelFontSize || 12;
    ctx.fillStyle = textColorOn(shape, shape.fill);
    ctx.font = `${fontSize}px ${canvasFont()}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    drawName(ctx, shape, label, { cx: notchIndent / 2, cy: 0, width: width - notchIndent - 10, height: height - 8 }, fontSize);
  }
};

/**
 * Receive signal shape - concave pentagon.
 */
export const activityReceiveSignalShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-receive-signal',
  metadata: {
    type: 'activity-receive-signal',
    name: 'Receive Signal',
    category: 'uml-activity',
    icon: '◁',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 100,
    defaultHeight: 50,
    description: 'Receive signal action',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const notchIndent = width * 0.15;

    path.moveTo(-hw + notchIndent, -hh);
    path.lineTo(hw, -hh);
    path.lineTo(hw, hh);
    path.lineTo(-hw + notchIndent, hh);
    path.lineTo(-hw, 0);
    path.closePath();

    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderReceiveSignal,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Swimlane Shape
// ============================================================================

/**
 * Partition type for UML activity partitions.
 */
export type PartitionType = 'dimension' | 'external';

/**
 * Swimlane custom properties interface.
 */
export interface SwimlaneProperties {
  /** Orientation: 'horizontal' = vertical lanes (columns), 'vertical' = horizontal lanes (rows) */
  orientation?: 'horizontal' | 'vertical';
  /** Lane headers (array of strings) */
  laneHeaders?: string[];
  /** Header height for horizontal orientation / header width for vertical orientation */
  headerSize?: number;
  /** Header background color */
  headerBackground?: string;
  /** Lane separator color */
  separatorColor?: string;
  /** Lane separator width */
  separatorWidth?: number;
  /** Custom lane widths (proportional weights) */
  laneWidths?: number[];
  /** Per-lane background colors */
  laneColors?: string[];
  /** Partition type (dimension or external) */
  partitionType?: PartitionType;
  /** Show nested partition indicators */
  showNestedPartitions?: boolean;
}

/**
 * Default swimlane properties.
 */
const DEFAULT_SWIMLANE: Required<SwimlaneProperties> = {
  orientation: 'horizontal',
  laneHeaders: ['Lane 1', 'Lane 2'],
  headerSize: 30,
  headerBackground: '#e0e0e0',
  separatorColor: '#000000',
  separatorWidth: 1,
  laneWidths: [],
  laneColors: [],
  partitionType: 'dimension',
  showNestedPartitions: false,
};

/**
 * Get swimlane properties from shape, with defaults.
 */
function getSwimlaneProps(shape: LibraryShape): Required<SwimlaneProperties> {
  const props = shape.customProperties as SwimlaneProperties | undefined;
  return {
    orientation: props?.orientation ?? DEFAULT_SWIMLANE.orientation,
    laneHeaders: props?.laneHeaders ?? DEFAULT_SWIMLANE.laneHeaders,
    headerSize: props?.headerSize ?? DEFAULT_SWIMLANE.headerSize,
    headerBackground: props?.headerBackground ?? DEFAULT_SWIMLANE.headerBackground,
    separatorColor: props?.separatorColor ?? DEFAULT_SWIMLANE.separatorColor,
    separatorWidth: props?.separatorWidth ?? DEFAULT_SWIMLANE.separatorWidth,
    laneWidths: props?.laneWidths ?? DEFAULT_SWIMLANE.laneWidths,
    laneColors: props?.laneColors ?? DEFAULT_SWIMLANE.laneColors,
    partitionType: props?.partitionType ?? DEFAULT_SWIMLANE.partitionType,
    showNestedPartitions: props?.showNestedPartitions ?? DEFAULT_SWIMLANE.showNestedPartitions,
  };
}

/**
 * Calculate lane sizes based on weights or equal distribution.
 */
function calculateLaneSizes(totalSize: number, numLanes: number, weights: number[]): number[] {
  if (weights.length === 0 || weights.length !== numLanes) {
    // Equal distribution
    return Array(numLanes).fill(totalSize / numLanes);
  }
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => (w / totalWeight) * totalSize);
}

/**
 * Truncate text with ellipsis if it exceeds maxWidth.
 * Returns the truncated text that fits within the specified width.
 */
function truncateTextWithEllipsis(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  const ellipsis = '…';

  // If text fits, return as-is
  if (ctx.measureText(text).width <= maxWidth) {
    return text;
  }

  // Binary search for optimal truncation point
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const truncated = text.slice(0, mid) + ellipsis;
    if (ctx.measureText(truncated).width <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return low > 0 ? text.slice(0, low) + ellipsis : ellipsis;
}

/**
 * Custom render function for swimlane.
 * Draws a container with labeled lanes.
 */
const renderSwimlane: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const props = getSwimlaneProps(shape);
  const numLanes = props.laneHeaders.length || 2;

  // Draw main border
  ctx.beginPath();
  ctx.rect(-hw, -hh, width, height);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.stroke();

  if (props.orientation === 'horizontal') {
    // Vertical lanes (columns) with header row at top
    const headerHeight = props.headerSize;
    const laneSizes = calculateLaneSizes(width, numLanes, props.laneWidths);

    // Draw header background
    ctx.fillStyle = props.headerBackground;
    ctx.fillRect(-hw, -hh, width, headerHeight);

    // Draw header/content separator
    ctx.strokeStyle = props.separatorColor;
    ctx.lineWidth = props.separatorWidth;
    ctx.beginPath();
    ctx.moveTo(-hw, -hh + headerHeight);
    ctx.lineTo(hw, -hh + headerHeight);
    ctx.stroke();

    // Draw lane separators, backgrounds, and headers
    let laneX = -hw;
    for (let i = 0; i < numLanes; i++) {
      const laneWidth = laneSizes[i] ?? width / numLanes;

      // Draw lane background color if specified
      const laneColor = props.laneColors[i];
      if (laneColor) {
        ctx.fillStyle = laneColor;
        ctx.fillRect(laneX, -hh + headerHeight, laneWidth, height - headerHeight);
      }

      // Draw vertical separator (skip first)
      if (i > 0) {
        ctx.strokeStyle = props.separatorColor;
        ctx.lineWidth = props.separatorWidth;
        ctx.beginPath();
        ctx.moveTo(laneX, -hh);
        ctx.lineTo(laneX, hh);
        ctx.stroke();
      }

      // Draw header text with ellipsis if needed
      const header = props.laneHeaders[i] || `Lane ${i + 1}`;
      ctx.fillStyle = textColorOn(shape, props.headerBackground);
      ctx.font = `${shape.labelFontSize || 12}px ${canvasFont()}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const maxTextWidth = laneWidth - 8;
      const displayText = truncateTextWithEllipsis(ctx, header, maxTextWidth);
      ctx.fillText(displayText, laneX + laneWidth / 2, -hh + headerHeight / 2);

      laneX += laneWidth;
    }

    // Draw nested partition indicator if enabled
    if (props.showNestedPartitions) {
      ctx.strokeStyle = props.separatorColor;
      ctx.setLineDash([4, 2]);
      ctx.beginPath();
      ctx.moveTo(-hw + 10, -hh + headerHeight + 10);
      ctx.lineTo(hw - 10, -hh + headerHeight + 10);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  } else {
    // Horizontal lanes (rows) with header column at left
    const headerWidth = props.headerSize;
    const laneSizes = calculateLaneSizes(height, numLanes, props.laneWidths);

    // Draw header background
    ctx.fillStyle = props.headerBackground;
    ctx.fillRect(-hw, -hh, headerWidth, height);

    // Draw header/content separator
    ctx.strokeStyle = props.separatorColor;
    ctx.lineWidth = props.separatorWidth;
    ctx.beginPath();
    ctx.moveTo(-hw + headerWidth, -hh);
    ctx.lineTo(-hw + headerWidth, hh);
    ctx.stroke();

    // Draw lane separators, backgrounds, and headers
    let laneY = -hh;
    for (let i = 0; i < numLanes; i++) {
      const laneHeight = laneSizes[i] ?? height / numLanes;

      // Draw lane background color if specified
      const laneColorV = props.laneColors[i];
      if (laneColorV) {
        ctx.fillStyle = laneColorV;
        ctx.fillRect(-hw + headerWidth, laneY, width - headerWidth, laneHeight);
      }

      // Draw horizontal separator (skip first)
      if (i > 0) {
        ctx.strokeStyle = props.separatorColor;
        ctx.lineWidth = props.separatorWidth;
        ctx.beginPath();
        ctx.moveTo(-hw, laneY);
        ctx.lineTo(hw, laneY);
        ctx.stroke();
      }

      // Draw header text with ellipsis if needed
      const header = props.laneHeaders[i] || `Lane ${i + 1}`;
      ctx.fillStyle = textColorOn(shape, props.headerBackground);
      ctx.font = `${shape.labelFontSize || 12}px ${canvasFont()}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const maxTextWidthV = headerWidth - 8;
      const displayTextV = truncateTextWithEllipsis(ctx, header, maxTextWidthV);
      ctx.fillText(displayTextV, -hw + headerWidth / 2, laneY + laneHeight / 2);

      laneY += laneHeight;
    }

    // Draw nested partition indicator if enabled
    if (props.showNestedPartitions) {
      ctx.strokeStyle = props.separatorColor;
      ctx.setLineDash([4, 2]);
      ctx.beginPath();
      ctx.moveTo(-hw + headerWidth + 10, -hh + 10);
      ctx.lineTo(-hw + headerWidth + 10, hh - 10);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // An external partition says so in its top-right corner: drawn last, so the
  // header band doesn't cover it. That corner is on the header row, or on the
  // first lane when the header is a column.
  if (props.partitionType === 'external') {
    const fontSize = 10;
    const under = props.orientation === 'horizontal' ? props.headerBackground : props.laneColors[0] || fill;
    ctx.fillStyle = textColorOn(shape, under);
    ctx.font = `italic ${fontSize}px ${canvasFont()}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText('«external»', hw - 4, -hh + 2, width - 8);
  }
};

/**
 * Dynamic anchors for swimlane - connection points at lane boundaries.
 */
const createSwimlaneAnchors = (
  shape: LibraryShape,
  width: number,
  height: number
): AnchorDefinition[] => {
  const props = getSwimlaneProps(shape);
  const numLanes = props.laneHeaders.length || 2;
  const anchors: AnchorDefinition[] = [
    // Corner anchors
    { position: 'top-left', x: () => -width / 2, y: () => -height / 2 },
    { position: 'top-right', x: () => width / 2, y: () => -height / 2 },
    { position: 'bottom-left', x: () => -width / 2, y: () => height / 2 },
    { position: 'bottom-right', x: () => width / 2, y: () => height / 2 },
    { position: 'center', x: () => 0, y: () => 0 },
  ];

  if (props.orientation === 'horizontal') {
    // Add anchors at lane centers (top and bottom)
    const laneWidth = width / numLanes;
    for (let i = 0; i < numLanes; i++) {
      const laneX = -width / 2 + (i + 0.5) * laneWidth;
      anchors.push({
        position: `lane-${i}-top`,
        x: () => laneX,
        y: () => -height / 2,
      });
      anchors.push({
        position: `lane-${i}-bottom`,
        x: () => laneX,
        y: () => height / 2,
      });
    }
  } else {
    // Add anchors at lane centers (left and right)
    const laneHeight = height / numLanes;
    for (let i = 0; i < numLanes; i++) {
      const laneY = -height / 2 + (i + 0.5) * laneHeight;
      anchors.push({
        position: `lane-${i}-left`,
        x: () => -width / 2,
        y: () => laneY,
      });
      anchors.push({
        position: `lane-${i}-right`,
        x: () => width / 2,
        y: () => laneY,
      });
    }
  }

  return anchors;
};

/**
 * Swimlane shape properties with enhanced customization.
 */
const swimlaneProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: false }),
  {
    key: 'customProperties.orientation',
    label: 'Orientation',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'horizontal', label: 'Horizontal (columns)' },
      { value: 'vertical', label: 'Vertical (rows)' },
    ],
    default: 'horizontal',
  },
  {
    key: 'customProperties.partitionType',
    label: 'Partition Type',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'dimension', label: 'Dimension (internal)' },
      { value: 'external', label: 'External' },
    ],
    default: 'dimension',
    helpText: 'UML partition classification',
  },
  {
    key: 'customProperties.headerSize',
    label: 'Header Size',
    type: 'number',
    section: 'custom',
    min: 20,
    max: 100,
    step: 5,
    default: 30,
  },
  {
    key: 'customProperties.headerBackground',
    label: 'Header Color',
    type: 'color',
    section: 'custom',
    default: '#e0e0e0',
  },
  {
    key: 'customProperties.separatorColor',
    label: 'Separator Color',
    type: 'color',
    section: 'custom',
    default: '#000000',
  },
  {
    key: 'customProperties.separatorWidth',
    label: 'Separator Width',
    type: 'number',
    section: 'custom',
    min: 1,
    max: 5,
    step: 1,
    default: 1,
  },
  {
    key: 'customProperties.showNestedPartitions',
    label: 'Show Nested Indicator',
    type: 'boolean',
    section: 'custom',
    default: false,
    helpText: 'Show visual indicator for nested partitions',
  },
];

/**
 * Transform a local point to world space for handle positioning.
 */
function localToWorld(local: Vec2, shape: LibraryShape): Vec2 {
  const rotated = local.rotate(shape.rotation);
  return new Vec2(rotated.x + shape.x, rotated.y + shape.y);
}

/**
 * Create custom handles for swimlane (lane dividers and header resize).
 */
function createSwimlaneCustomHandles(shape: LibraryShape): Handle[] {
  const props = getSwimlaneProps(shape);
  const { width, height } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const numLanes = props.laneHeaders.length || 2;
  const handles: Handle[] = [];

  if (props.orientation === 'horizontal') {
    // Vertical lanes (columns) - lane dividers are vertical lines
    const laneSizes = calculateLaneSizes(width, numLanes, props.laneWidths);

    // Lane divider handles (n-1 dividers for n lanes)
    let laneX = -hw;
    for (let i = 0; i < numLanes - 1; i++) {
      laneX += laneSizes[i] ?? width / numLanes;
      const world = localToWorld(new Vec2(laneX, 0), shape);
      handles.push({
        type: `lane-divider-${i}`,
        x: world.x,
        y: world.y,
        cursor: 'col-resize',
        metadata: { data: { index: i }, style: 'line' },
      });
    }

    // Header resize handle (on the header/content separator line)
    const headerWorld = localToWorld(new Vec2(0, -hh + props.headerSize), shape);
    handles.push({
      type: 'header-resize',
      x: headerWorld.x,
      y: headerWorld.y,
      cursor: 'row-resize',
      metadata: { style: 'line' },
    });
  } else {
    // Horizontal lanes (rows) - lane dividers are horizontal lines
    const laneSizes = calculateLaneSizes(height, numLanes, props.laneWidths);

    // Lane divider handles
    let laneY = -hh;
    for (let i = 0; i < numLanes - 1; i++) {
      laneY += laneSizes[i] ?? height / numLanes;
      const world = localToWorld(new Vec2(0, laneY), shape);
      handles.push({
        type: `lane-divider-${i}`,
        x: world.x,
        y: world.y,
        cursor: 'row-resize',
        metadata: { data: { index: i }, style: 'line' },
      });
    }

    // Header resize handle (on the header/content separator line)
    const headerWorld = localToWorld(new Vec2(-hw + props.headerSize, 0), shape);
    handles.push({
      type: 'header-resize',
      x: headerWorld.x,
      y: headerWorld.y,
      cursor: 'col-resize',
      metadata: { style: 'line' },
    });
  }

  return handles;
}

/**
 * Swimlane shape - container with labeled vertical or horizontal lanes.
 */
export const activitySwimlaneShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-swimlane',
  frame: true,
  metadata: {
    type: 'activity-swimlane',
    name: 'Swimlane',
    category: 'uml-activity',
    icon: '▤',
    properties: swimlaneProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 400,
    defaultHeight: 300,
    description: 'Swimlane container for partitioning activity diagrams',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  dynamicAnchors: createSwimlaneAnchors,
  customRender: renderSwimlane,
  customLabelRendering: true,
  hitTestMode: 'bounds',
  customHandles: createSwimlaneCustomHandles,
};

// ============================================================================
// Decision Node Shape
// ============================================================================

/**
 * Decision node custom properties.
 */
export interface DecisionProperties {
  decisionInput?: string;
}

/**
 * Custom render function for decision node (diamond).
 */
const renderDecisionNode: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Draw diamond
  ctx.beginPath();
  ctx.moveTo(0, -hh);
  ctx.lineTo(hw, 0);
  ctx.lineTo(0, hh);
  ctx.lineTo(-hw, 0);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.stroke();

  // The decision input, above the diamond.
  const notes = decisionNotes(shape);
  if (notes.length > 0) {
    ctx.fillStyle = textColorBeside(shape, stroke);
    drawNotes(ctx, notes);
  }
};

/** A decision's «decisionInput», above the diamond. */
function decisionNotes(shape: LibraryShape): Note[] {
  const input = (shape.customProperties as DecisionProperties | undefined)?.decisionInput || '';
  if (!input) return [];
  return [{ text: `«decisionInput» ${input}`, size: 10, x: 0, y: -shape.height / 2 - 4, align: 'center', baseline: 'bottom' }];
}

/**
 * Decision node properties.
 */
const decisionProperties: PropertyDefinition[] = [
  ...createStandardProperties({}),
  {
    key: 'customProperties.decisionInput',
    label: 'Decision Input',
    type: 'string',
    section: 'custom',
    placeholder: 'inputName',
    helpText: 'Optional decision input behavior',
  },
];

/**
 * Decision node shape - diamond for branching.
 */
export const activityDecisionShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-decision',
  metadata: {
    type: 'activity-decision',
    name: 'Decision',
    category: 'uml-activity',
    icon: '◇',
    properties: decisionProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 40,
    defaultHeight: 40,
    aspectRatioLocked: true,
    description: 'Decision node for conditional branching',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    path.moveTo(0, -hh);
    path.lineTo(hw, 0);
    path.lineTo(0, hh);
    path.lineTo(-hw, 0);
    path.closePath();
    return path;
  },
  anchors: [
    { position: 'center', x: () => 0, y: () => 0 },
    { position: 'top', x: () => 0, y: (_, h) => -h / 2 },
    { position: 'bottom', x: () => 0, y: (_, h) => h / 2 },
    { position: 'left', x: (w) => -w / 2, y: () => 0 },
    { position: 'right', x: (w) => w / 2, y: () => 0 },
  ],
  customRender: renderDecisionNode,
  outsideTextBox: (shape, measure) => notesBox(decisionNotes(shape), measure),
  hitTestMode: 'path',
};

// ============================================================================
// Merge Node Shape
// ============================================================================

/**
 * Custom render function for merge node (diamond without decision input).
 */
const renderMergeNode: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Draw diamond
  ctx.beginPath();
  ctx.moveTo(0, -hh);
  ctx.lineTo(hw, 0);
  ctx.lineTo(0, hh);
  ctx.lineTo(-hw, 0);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.stroke();
};

/**
 * Merge node shape - diamond for merging flows.
 */
export const activityMergeShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-merge',
  metadata: {
    type: 'activity-merge',
    name: 'Merge',
    category: 'uml-activity',
    icon: '◆',
    properties: createStandardProperties({}),
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 40,
    defaultHeight: 40,
    aspectRatioLocked: true,
    description: 'Merge node for combining flows',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    path.moveTo(0, -hh);
    path.lineTo(hw, 0);
    path.lineTo(0, hh);
    path.lineTo(-hw, 0);
    path.closePath();
    return path;
  },
  anchors: [
    { position: 'center', x: () => 0, y: () => 0 },
    { position: 'top', x: () => 0, y: (_, h) => -h / 2 },
    { position: 'bottom', x: () => 0, y: (_, h) => h / 2 },
    { position: 'left', x: (w) => -w / 2, y: () => 0 },
    { position: 'right', x: (w) => w / 2, y: () => 0 },
  ],
  customRender: renderMergeNode,
  hitTestMode: 'path',
};

// ============================================================================
// Accept Event Action Shape
// ============================================================================

/**
 * Accept event shape - concave pentagon (same as receive signal).
 */
export const activityAcceptEventShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-accept-event',
  metadata: {
    type: 'activity-accept-event',
    name: 'Accept Event',
    category: 'uml-activity',
    icon: '◁',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 100,
    defaultHeight: 50,
    description: 'Accept event action (waits for event)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const notchIndent = width * 0.15;
    path.moveTo(-hw + notchIndent, -hh);
    path.lineTo(hw, -hh);
    path.lineTo(hw, hh);
    path.lineTo(-hw + notchIndent, hh);
    path.lineTo(-hw, 0);
    path.closePath();
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderReceiveSignal, // Reuse receive signal render
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Accept Time Event Shape (Hourglass)
// ============================================================================

/**
 * Time event custom properties.
 */
export interface TimeEventProperties {
  timeExpression?: string;
}

/**
 * Custom render function for accept time event (hourglass).
 */
const renderTimeEvent: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Draw hourglass shape
  ctx.beginPath();
  ctx.moveTo(-hw, -hh);
  ctx.lineTo(hw, -hh);
  ctx.lineTo(0, 0);
  ctx.lineTo(hw, hh);
  ctx.lineTo(-hw, hh);
  ctx.lineTo(0, 0);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.stroke();

  // The time expression, below the hourglass.
  const notes = timeEventNotes(shape);
  if (notes.length > 0) {
    ctx.fillStyle = textColorBeside(shape, stroke);
    drawNotes(ctx, notes);
  }
};

/** A time event's expression, below the hourglass. */
function timeEventNotes(shape: LibraryShape): Note[] {
  const expression = (shape.customProperties as TimeEventProperties | undefined)?.timeExpression || '';
  if (!expression) return [];
  return [{ text: expression, size: 10, x: 0, y: shape.height / 2 + 4, align: 'center', baseline: 'top' }];
}

/**
 * Time event properties.
 */
const timeEventProperties: PropertyDefinition[] = [
  ...createStandardProperties({}),
  {
    key: 'customProperties.timeExpression',
    label: 'Time Expression',
    type: 'string',
    section: 'custom',
    placeholder: 'after(5s)',
    helpText: 'Time trigger expression',
  },
];

/**
 * Accept time event shape - hourglass symbol.
 */
export const activityTimeEventShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-time-event',
  metadata: {
    type: 'activity-time-event',
    name: 'Time Event',
    category: 'uml-activity',
    icon: '⌛',
    properties: timeEventProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 30,
    defaultHeight: 40,
    description: 'Accept time event action (timer trigger)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    path.moveTo(-hw, -hh);
    path.lineTo(hw, -hh);
    path.lineTo(0, 0);
    path.lineTo(hw, hh);
    path.lineTo(-hw, hh);
    path.lineTo(0, 0);
    path.closePath();
    return path;
  },
  anchors: [
    { position: 'center', x: () => 0, y: () => 0 },
    { position: 'top', x: () => 0, y: (_, h) => -h / 2 },
    { position: 'bottom', x: () => 0, y: (_, h) => h / 2 },
  ],
  customRender: renderTimeEvent,
  outsideTextBox: (shape, measure) => notesBox(timeEventNotes(shape), measure),
  hitTestMode: 'path',
};

// ============================================================================
// Object Node Shape
// ============================================================================

/**
 * Object node custom properties.
 */
export interface ObjectNodeProperties {
  objectName?: string;
  objectType?: string;
  state?: string;
  ordering?: 'FIFO' | 'LIFO' | 'ordered' | 'unordered';
}

/**
 * Custom render function for object node.
 */
const renderObjectNode: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Get custom properties
  const customProps = shape.customProperties as ObjectNodeProperties | undefined;
  const objectName = customProps?.objectName || shape.label || 'object';
  const objectType = customProps?.objectType || '';
  const state = customProps?.state || '';
  const ordering = customProps?.ordering || '';

  // Draw rectangle
  ctx.fillStyle = fill || '#ffffff';
  ctx.fillRect(-hw, -hh, width, height);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.strokeRect(-hw, -hh, width, height);

  // Build label text
  let labelText = objectName;
  if (objectType) {
    labelText = `${objectName} : ${objectType}`;
  }
  if (state) {
    labelText = `${labelText} [${state}]`;
  }

  // Draw label
  const fontSize = shape.labelFontSize || 12;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  drawName(ctx, shape, labelText, { cx: 0, cy: 0, width: width - 8, height: height - 8 }, fontSize);

  // Draw ordering annotation if present
  if (ordering) {
    const annotFontSize = 9;
    ctx.font = `${annotFontSize}px ${canvasFont()}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`{${ordering}}`, hw - 4, hh - 2, width - 8);
  }
};

/**
 * Object node properties.
 */
const objectNodeProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: true }),
  {
    key: 'customProperties.objectName',
    label: 'Object Name',
    type: 'string',
    section: 'custom',
    placeholder: 'objectName',
  },
  {
    key: 'customProperties.objectType',
    label: 'Object Type',
    type: 'string',
    section: 'custom',
    placeholder: 'ClassName',
  },
  {
    key: 'customProperties.state',
    label: 'State',
    type: 'string',
    section: 'custom',
    placeholder: 'approved',
    helpText: 'Current state (shown in brackets)',
  },
  {
    key: 'customProperties.ordering',
    label: 'Ordering',
    type: 'select',
    section: 'custom',
    options: [
      { value: '', label: 'None' },
      { value: 'FIFO', label: 'FIFO' },
      { value: 'LIFO', label: 'LIFO' },
      { value: 'ordered', label: 'Ordered' },
      { value: 'unordered', label: 'Unordered' },
    ],
    default: '',
  },
];

/**
 * Object node shape - rectangle with name:Type[state].
 */
export const activityObjectShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-object',
  metadata: {
    type: 'activity-object',
    name: 'Object Node',
    category: 'uml-activity',
    icon: '▭',
    properties: objectNodeProperties,
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 80,
    defaultHeight: 40,
    description: 'Object node (data flowing through activity)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderObjectNode,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Data Store Shape
// ============================================================================

/**
 * Data store custom properties.
 */
export interface DataStoreProperties {
  storeName?: string;
}

/** How far below a data store's top its lip (the cylinder's top edge) runs. */
const DATA_STORE_LIP = 8;

/**
 * Custom render function for data store.
 */
const renderDataStore: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Get custom properties
  const customProps = shape.customProperties as DataStoreProperties | undefined;
  const storeName = customProps?.storeName || shape.label || 'datastore';

  // Draw cylinder (simplified as rectangle with top/bottom lines)
  ctx.fillStyle = fill || '#ffffff';
  ctx.fillRect(-hw, -hh, width, height);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.strokeRect(-hw, -hh, width, height);

  // Draw top line (indicating cylinder top)
  const lip = -hh + DATA_STORE_LIP;
  ctx.beginPath();
  ctx.moveTo(-hw, lip);
  ctx.lineTo(hw, lip);
  ctx.stroke();

  // Draw the stereotype under the lip: drawn from above it, at the 11 px of
  // finding F, the lip ran through the keyword.
  const fontSize = STEREOTYPE_FONT_SIZE;
  const keywordTop = lip + 2;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('«datastore»', 0, keywordTop, width - 8);

  // Draw the store name in the space under the stereotype
  const nameFontSize = shape.labelFontSize || 12;
  const nameTop = keywordTop + fontSize;
  const nameBottom = hh - 2;
  drawName(ctx, shape, storeName, { cx: 0, cy: (nameTop + nameBottom) / 2, width: width - 8, height: nameBottom - nameTop }, nameFontSize);
};

/**
 * Data store properties.
 */
const dataStoreProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: true }),
  {
    key: 'customProperties.storeName',
    label: 'Store Name',
    type: 'string',
    section: 'custom',
    placeholder: 'DatabaseName',
  },
];

/**
 * Data store shape - rectangle with datastore stereotype.
 */
export const activityDataStoreShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-datastore',
  metadata: {
    type: 'activity-datastore',
    name: 'Data Store',
    category: 'uml-activity',
    icon: '🗄',
    properties: dataStoreProperties,
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 80,
    defaultHeight: 50,
    description: 'Data store (persistent data)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderDataStore,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Central Buffer Shape
// ============================================================================

/**
 * Central buffer custom properties.
 */
export interface CentralBufferProperties {
  bufferName?: string;
  ordering?: 'FIFO' | 'LIFO' | 'ordered' | 'unordered';
}

/**
 * Custom render function for central buffer.
 */
const renderCentralBuffer: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Get custom properties
  const customProps = shape.customProperties as CentralBufferProperties | undefined;
  const bufferName = customProps?.bufferName || shape.label || 'buffer';
  const ordering = customProps?.ordering || '';

  // Draw rectangle
  ctx.fillStyle = fill || '#ffffff';
  ctx.fillRect(-hw, -hh, width, height);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.strokeRect(-hw, -hh, width, height);

  // Draw stereotype
  const fontSize = STEREOTYPE_FONT_SIZE;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('«centralBuffer»', 0, -hh + 2, width - 8);

  // Draw the buffer name in the space under the stereotype
  const nameFontSize = shape.labelFontSize || 12;
  const nameTop = -hh + 2 + fontSize;
  const nameBottom = hh - 2;
  drawName(ctx, shape, bufferName, { cx: 0, cy: (nameTop + nameBottom) / 2, width: width - 8, height: nameBottom - nameTop }, nameFontSize);

  // Draw ordering annotation if present
  if (ordering) {
    const annotFontSize = 9;
    ctx.font = `${annotFontSize}px ${canvasFont()}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`{${ordering}}`, hw - 4, hh - 2, width - 8);
  }
};

/**
 * Central buffer properties.
 */
const centralBufferProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: true }),
  {
    key: 'customProperties.bufferName',
    label: 'Buffer Name',
    type: 'string',
    section: 'custom',
    placeholder: 'BufferName',
  },
  {
    key: 'customProperties.ordering',
    label: 'Ordering',
    type: 'select',
    section: 'custom',
    options: [
      { value: '', label: 'None' },
      { value: 'FIFO', label: 'FIFO' },
      { value: 'LIFO', label: 'LIFO' },
      { value: 'ordered', label: 'Ordered' },
      { value: 'unordered', label: 'Unordered' },
    ],
    default: '',
  },
];

/**
 * Central buffer shape - rectangle with centralBuffer stereotype.
 */
export const activityCentralBufferShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-buffer',
  metadata: {
    type: 'activity-buffer',
    name: 'Central Buffer',
    category: 'uml-activity',
    icon: '⬜',
    properties: centralBufferProperties,
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 80,
    defaultHeight: 50,
    description: 'Central buffer (temporary storage)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderCentralBuffer,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Pin Shape
// ============================================================================

/**
 * Pin custom properties.
 */
export interface PinProperties {
  pinType?: 'input' | 'output';
  pinName?: string;
  dataType?: string;
}

/**
 * Custom render function for pin.
 */
const renderPin: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Get custom properties
  const customProps = shape.customProperties as PinProperties | undefined;
  const pinType = customProps?.pinType || 'input';

  // Draw small square
  ctx.fillStyle = fill || '#ffffff';
  ctx.fillRect(-hw, -hh, width, height);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.strokeRect(-hw, -hh, width, height);

  // Draw directional indicator (small arrow)
  if (pinType === 'input') {
    // Arrow pointing into the pin
    ctx.beginPath();
    ctx.moveTo(-hw - 3, 0);
    ctx.lineTo(-hw + 3, -3);
    ctx.lineTo(-hw + 3, 3);
    ctx.closePath();
    ctx.fillStyle = stroke || '#000000';
    ctx.fill();
  } else {
    // Arrow pointing out of the pin
    ctx.beginPath();
    ctx.moveTo(hw + 3, 0);
    ctx.lineTo(hw - 3, -3);
    ctx.lineTo(hw - 3, 3);
    ctx.closePath();
    ctx.fillStyle = stroke || '#000000';
    ctx.fill();
  }

  // The pin's name and type, below it.
  const notes = pinNotes(shape);
  if (notes.length > 0) {
    ctx.fillStyle = textColorBeside(shape, stroke);
    drawNotes(ctx, notes);
  }
};

/** A pin's "name : Type" (or whichever it has), below it. */
function pinNotes(shape: LibraryShape): Note[] {
  const props = shape.customProperties as PinProperties | undefined;
  const pinName = props?.pinName || '';
  const dataType = props?.dataType || '';
  if (!pinName && !dataType) return [];
  const text = pinName && dataType ? `${pinName} : ${dataType}` : pinName || dataType;
  return [{ text, size: 9, x: 0, y: shape.height / 2 + 2, align: 'center', baseline: 'top' }];
}

/**
 * Pin properties.
 */
const pinProperties: PropertyDefinition[] = [
  ...createStandardProperties({}),
  {
    key: 'customProperties.pinType',
    label: 'Pin Type',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'input', label: 'Input' },
      { value: 'output', label: 'Output' },
    ],
    default: 'input',
  },
  {
    key: 'customProperties.pinName',
    label: 'Pin Name',
    type: 'string',
    section: 'custom',
    placeholder: 'pinName',
  },
  {
    key: 'customProperties.dataType',
    label: 'Data Type',
    type: 'string',
    section: 'custom',
    placeholder: 'DataType',
  },
];

/**
 * Pin shape - small square attached to action boundaries.
 */
export const activityPinShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-pin',
  metadata: {
    type: 'activity-pin',
    name: 'Pin',
    category: 'uml-activity',
    icon: '□',
    properties: pinProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 16,
    defaultHeight: 16,
    aspectRatioLocked: true,
    description: 'Input/Output pin for action data flow',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: [
    { position: 'center', x: () => 0, y: () => 0 },
    { position: 'left', x: (w) => -w / 2, y: () => 0 },
    { position: 'right', x: (w) => w / 2, y: () => 0 },
  ],
  customRender: renderPin,
  outsideTextBox: (shape, measure) => notesBox(pinNotes(shape), measure),
  hitTestMode: 'path',
};

// ============================================================================
// Expansion Region Shape
// ============================================================================

/**
 * Expansion region custom properties.
 */
export interface ExpansionRegionProperties {
  mode?: 'parallel' | 'iterative' | 'stream';
}

/**
 * Custom render function for expansion region.
 */
const renderExpansionRegion: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  // The expansion nodes: on an open frame, filled with the outline's contrast so
  // their borders show in either theme.
  const nodeFill = fill || getContrastColor(stroke || '#000000');
  const hw = width / 2;
  const hh = height / 2;
  const cornerRadius = 10;

  // Get custom properties
  const customProps = shape.customProperties as ExpansionRegionProperties | undefined;
  const mode = customProps?.mode || 'parallel';

  // Draw rounded dashed rectangle
  ctx.beginPath();
  ctx.moveTo(-hw + cornerRadius, -hh);
  ctx.lineTo(hw - cornerRadius, -hh);
  ctx.quadraticCurveTo(hw, -hh, hw, -hh + cornerRadius);
  ctx.lineTo(hw, hh - cornerRadius);
  ctx.quadraticCurveTo(hw, hh, hw - cornerRadius, hh);
  ctx.lineTo(-hw + cornerRadius, hh);
  ctx.quadraticCurveTo(-hw, hh, -hw, hh - cornerRadius);
  ctx.lineTo(-hw, -hh + cornerRadius);
  ctx.quadraticCurveTo(-hw, -hh, -hw + cornerRadius, -hh);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.setLineDash([6, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Draw expansion nodes (small rectangles) on edges
  const nodeSize = 12;
  const nodeY = -hh - nodeSize / 2;

  // Input nodes (top-left)
  for (let i = 0; i < 3; i++) {
    const nodeX = -hw + 20 + i * (nodeSize + 2);
    ctx.fillStyle = nodeFill;
    ctx.fillRect(nodeX, nodeY, nodeSize, nodeSize);
    ctx.strokeRect(nodeX, nodeY, nodeSize, nodeSize);
  }

  // Output nodes (bottom-left)
  const outputY = hh - nodeSize / 2;
  for (let i = 0; i < 3; i++) {
    const nodeX = -hw + 20 + i * (nodeSize + 2);
    ctx.fillStyle = nodeFill;
    ctx.fillRect(nodeX, outputY, nodeSize, nodeSize);
    ctx.strokeRect(nodeX, outputY, nodeSize, nodeSize);
  }

  // Draw mode keyword
  const fontSize = STEREOTYPE_FONT_SIZE;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText(`«${mode}»`, hw - 4, -hh + 4, width - 20);
};

/**
 * Expansion region properties.
 */
const expansionRegionProperties: PropertyDefinition[] = [
  ...createStandardProperties({}),
  {
    key: 'customProperties.mode',
    label: 'Execution Mode',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'parallel', label: 'Parallel' },
      { value: 'iterative', label: 'Iterative' },
      { value: 'stream', label: 'Stream' },
    ],
    default: 'parallel',
  },
];

/**
 * Expansion region shape - container for iterative/parallel execution.
 */
export const activityExpansionRegionShape: LibraryShapeDefinition = {
  type: 'activity-expansion',
  frame: true,
  metadata: {
    type: 'activity-expansion',
    name: 'Expansion Region',
    category: 'uml-activity',
    icon: '⬚',
    properties: expansionRegionProperties,
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 200,
    defaultHeight: 150,
    description: 'Expansion region for iterative/parallel processing',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderExpansionRegion,
  pathIsHitArea: true,
  defaultFill: null,
  defaultStroke: 'auto',
  hitTestMode: 'bounds',
};

// ============================================================================
// Interruptible Region Shape
// ============================================================================

/**
 * Custom render function for interruptible region.
 */
const renderInterruptibleRegion: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const cornerRadius = 10;

  // Draw rounded dashed rectangle
  ctx.beginPath();
  ctx.moveTo(-hw + cornerRadius, -hh);
  ctx.lineTo(hw - cornerRadius, -hh);
  ctx.quadraticCurveTo(hw, -hh, hw, -hh + cornerRadius);
  ctx.lineTo(hw, hh - cornerRadius);
  ctx.quadraticCurveTo(hw, hh, hw - cornerRadius, hh);
  ctx.lineTo(-hw + cornerRadius, hh);
  ctx.quadraticCurveTo(-hw, hh, -hw, hh - cornerRadius);
  ctx.lineTo(-hw, -hh + cornerRadius);
  ctx.quadraticCurveTo(-hw, -hh, -hw + cornerRadius, -hh);
  ctx.closePath();

  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.setLineDash([6, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  // Draw lightning bolt / zigzag indicator in corner
  const zigzagSize = 16;
  const zigX = hw - 20;
  const zigY = -hh + 10;

  ctx.beginPath();
  ctx.moveTo(zigX, zigY);
  ctx.lineTo(zigX - 6, zigY + zigzagSize / 2);
  ctx.lineTo(zigX + 2, zigY + zigzagSize / 2);
  ctx.lineTo(zigX - 4, zigY + zigzagSize);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = 2;
  ctx.stroke();
};

/**
 * Interruptible region shape - dashed rectangle with lightning indicator.
 */
export const activityInterruptibleRegionShape: LibraryShapeDefinition = {
  type: 'activity-interruptible',
  frame: true,
  metadata: {
    type: 'activity-interruptible',
    name: 'Interruptible Region',
    category: 'uml-activity',
    icon: '⚡',
    properties: createStandardProperties({}),
    supportsLabel: false,
    supportsIcon: false,
    defaultWidth: 200,
    defaultHeight: 150,
    description: 'Interruptible activity region',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderInterruptibleRegion,
  pathIsHitArea: true,
  defaultFill: null,
  defaultStroke: 'auto',
  hitTestMode: 'bounds',
};

// ============================================================================
// Activity Parameter Node Shape
// ============================================================================

/**
 * Activity parameter custom properties.
 */
export interface ActivityParameterProperties {
  direction?: 'in' | 'out' | 'inout';
  paramName?: string;
  paramType?: string;
}

/**
 * Custom render function for activity parameter node.
 */
const renderActivityParameter: CustomRenderFunction = (ctx, shape) => {
  const { width, height, stroke, fill } = shape;
  const hw = width / 2;
  const hh = height / 2;

  // Get custom properties
  const customProps = shape.customProperties as ActivityParameterProperties | undefined;
  const direction = customProps?.direction || 'in';
  const paramName = customProps?.paramName || shape.label || 'param';
  const paramType = customProps?.paramType || '';

  // Draw rectangle (half-overlapping activity boundary style)
  ctx.fillStyle = fill || '#ffffff';
  ctx.fillRect(-hw, -hh, width, height);
  ctx.strokeStyle = stroke || '#000000';
  ctx.lineWidth = shape.strokeWidth || 1;
  ctx.strokeRect(-hw, -hh, width, height);

  // Build label text
  let labelText = paramName;
  if (paramType) {
    labelText = `${paramName} : ${paramType}`;
  }

  // Add direction indicator
  let dirIndicator = '';
  if (direction === 'in') {
    dirIndicator = '▶ ';
  } else if (direction === 'out') {
    dirIndicator = '◀ ';
  } else {
    dirIndicator = '◀▶ ';
  }

  // Draw label
  const fontSize = shape.labelFontSize || 11;
  ctx.fillStyle = textColorOn(shape, shape.fill);
  ctx.font = `${fontSize}px ${canvasFont()}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  drawName(ctx, shape, dirIndicator + labelText, { cx: 0, cy: 0, width: width - 8, height: height - 8 }, fontSize);
};

/**
 * Activity parameter properties.
 */
const activityParameterProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: true }),
  {
    key: 'customProperties.direction',
    label: 'Direction',
    type: 'select',
    section: 'custom',
    options: [
      { value: 'in', label: 'In' },
      { value: 'out', label: 'Out' },
      { value: 'inout', label: 'In/Out' },
    ],
    default: 'in',
  },
  {
    key: 'customProperties.paramName',
    label: 'Parameter Name',
    type: 'string',
    section: 'custom',
    placeholder: 'paramName',
  },
  {
    key: 'customProperties.paramType',
    label: 'Parameter Type',
    type: 'string',
    section: 'custom',
    placeholder: 'DataType',
  },
];

/**
 * Activity parameter node shape - pin-like shape at activity boundary.
 */
export const activityParameterShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'activity-parameter',
  metadata: {
    type: 'activity-parameter',
    name: 'Activity Parameter',
    category: 'uml-activity',
    icon: '▯',
    properties: activityParameterProperties,
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 100,
    defaultHeight: 30,
    description: 'Activity parameter node (input/output)',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  customRender: renderActivityParameter,
  textOnFill: true,
  customLabelRendering: true,
  hitTestMode: 'path',
};

// ============================================================================
// Export all activity diagram shapes
// ============================================================================

/**
 * All UML Activity Diagram shape definitions.
 */
export const activityDiagramShapes: LibraryShapeDefinition[] = [
  activityActionShape,
  activityInitialShape,
  activityFinalShape,
  activityFlowFinalShape,
  activityForkJoinShape,
  activitySendSignalShape,
  activityReceiveSignalShape,
  activitySwimlaneShape,
  activityDecisionShape,
  activityMergeShape,
  activityAcceptEventShape,
  activityTimeEventShape,
  activityObjectShape,
  activityDataStoreShape,
  activityCentralBufferShape,
  activityPinShape,
  activityExpansionRegionShape,
  activityInterruptibleRegionShape,
  activityParameterShape,
];
