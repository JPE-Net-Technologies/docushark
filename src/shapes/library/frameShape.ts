/**
 * Frames (DSK-238): a titled region of the canvas. Moving a frame moves what
 * lies entirely inside it; resizing one only changes what's inside. Nothing
 * records what a frame holds: it's worked out from where shapes sit, each time
 * (a stored list of children is what caused DSK-221). Those rules are in
 * `../frames.ts`.
 *
 * The title sits above the top-left corner. Only the title and the border take
 * a click, so a drag on a frame's empty inside draws a selection box, as on the
 * open canvas, and the shapes inside stay easy to pick.
 */

import type { LibraryShapeDefinition, LocalBox } from './ShapeLibraryTypes';
import { createStandardAnchors } from './ShapeLibraryTypes';
import { createStandardProperties } from '../ShapeMetadata';
import { DEFAULT_LIBRARY_SHAPE, type LibraryShape } from '../Shape';
import { RecordedPath } from '../path/RecordedPath';
import { Box } from '../../math/Box';
import { Vec2 } from '../../math/Vec2';
import { localToWorld, worldToLocal } from '../utils/localSpace';
import { LINE_HEIGHT_RATIO, mergeLabelSpec } from '../label/LabelSpec';
import { LIBRARY_LABEL_SPEC } from '../label/specs';
import { measureFontText } from '../label/fontMeasure';

export const FRAME_TYPE = 'frame';

/** Space between a frame's title and its top edge. */
export const FRAME_TITLE_GAP = 6;

/** How far either side of a frame's edge a click still takes the frame. */
export const FRAME_EDGE_REACH = 6;

/** A new frame's outline: quiet, and readable on a light or a dark canvas. */
export const FRAME_STROKE = '#94a3b8';

interface Titled {
  width: number;
  height: number;
  label?: string;
  labelFontSize?: number;
  labelFontFamily?: string;
}

const fontSizeOf = (shape: { labelFontSize?: number } | undefined) =>
  shape?.labelFontSize || DEFAULT_LIBRARY_SHAPE.labelFontSize;

/** The strip above a frame that holds its title, in the frame's own coordinates. */
export function frameTitleBox(width: number, height: number, shape?: { labelFontSize?: number }): LocalBox {
  const bottom = -height / 2 - FRAME_TITLE_GAP;
  return { minX: -width / 2, maxX: width / 2, minY: bottom - fontSizeOf(shape) * LINE_HEIGHT_RATIO, maxY: bottom };
}

/** The bounds of a box in a shape's own coordinates, in the world. */
function worldBoxOf(shape: LibraryShape | Titled, box: LocalBox): Box {
  const corners = [
    new Vec2(box.minX, box.minY),
    new Vec2(box.maxX, box.minY),
    new Vec2(box.maxX, box.maxY),
    new Vec2(box.minX, box.maxY),
  ].map((p) => localToWorld(p, shape as LibraryShape));
  return Box.fromPointArray(corners);
}

/** A frame's area in the world, without its title: what decides what's inside it. */
export function frameBody(frame: Titled & { x: number; y: number; rotation?: number }): Box {
  const hw = frame.width / 2;
  const hh = frame.height / 2;
  return worldBoxOf(frame, { minX: -hw, minY: -hh, maxX: hw, maxY: hh });
}

/** True when `point` (in the frame's own coordinates) is on the frame's title. */
function onTitle(shape: Titled, local: Vec2): boolean {
  const title = frameTitleBox(shape.width, shape.height, shape);
  const font = `${fontSizeOf(shape)}px ${shape.labelFontFamily || 'sans-serif'}`;
  const textWidth = Math.min(shape.width, measureFontText(shape.label ?? '', font));
  if (textWidth <= 0) return false;
  return (
    local.y >= title.minY &&
    local.y <= title.maxY + FRAME_TITLE_GAP &&
    local.x >= title.minX &&
    local.x <= title.minX + textWidth + FRAME_EDGE_REACH
  );
}

/** True when `point` (in the frame's own coordinates) is on the frame's border. */
function onBorder(shape: Titled & { strokeWidth?: number }, local: Vec2): boolean {
  const reach = Math.max(FRAME_EDGE_REACH, shape.strokeWidth ?? 0);
  const x = Math.abs(local.x);
  const y = Math.abs(local.y);
  const hw = shape.width / 2;
  const hh = shape.height / 2;
  return x <= hw + reach && y <= hh + reach && (x >= hw - reach || y >= hh - reach);
}

export const frameShape: LibraryShapeDefinition = {
  type: FRAME_TYPE,
  // It holds other shapes: auto-layout leaves it, and what's drawn in it, alone.
  frame: true,
  metadata: {
    type: FRAME_TYPE,
    name: 'Frame',
    category: 'basic',
    icon: '⬚',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 480,
    defaultHeight: 320,
    description: 'A titled region: moving it moves what is inside it, and the command palette finds it by its title',
  },
  // See-through, so it never hides what it holds.
  defaultFill: null,
  defaultStroke: FRAME_STROKE,
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    path.rect(-width / 2, -height / 2, width, height);
    return path;
  },
  anchors: createStandardAnchors(),
  // The title and the border take a click; the inside doesn't.
  customHitTest: (shape, worldPoint) => {
    const local = worldToLocal(worldPoint, shape);
    return onBorder(shape, local) || onTitle(shape, local);
  },
  // The bounds take in the title, so a click on it finds the frame.
  customBounds: (shape) => {
    const hw = shape.width / 2;
    const hh = shape.height / 2;
    const title = frameTitleBox(shape.width, shape.height, shape);
    return worldBoxOf(shape, { minX: -hw, minY: title.minY, maxX: hw, maxY: hh });
  },
  // The title: one line above the top-left corner, where in-place editing opens.
  labelBox: (width, height, shape) => frameTitleBox(width, height, shape),
  labelSpec: mergeLabelSpec(LIBRARY_LABEL_SPEC, {
    align: 'left',
    verticalAlign: 'bottom',
    singleLine: true,
    insetRatio: { w: 1, h: 1 },
    background: false,
  }),
};
