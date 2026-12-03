/**
 * Factory for creating ShapeHandler implementations from a ShapeDefinition.
 *
 * Declarative definitions are converted into fully functional handlers
 * (render, hit test, bounds, handles, anchors, label editing). The factory
 * defaults to centered-box geometry and lets a definition override any aspect
 * (size accessor, hit test, bounds, handles, create) — so it can express both
 * library shapes and the core box primitives (rectangle, ellipse).
 */

import { Vec2 } from '../../math/Vec2';
import { Box } from '../../math/Box';
import type { ShapeHandler } from '../ShapeRegistry';
import type {
  Shape,
  BaseShape,
  LibraryShape,
  Handle,
  HandleType,
  Anchor,
  AnchorPosition,
  IconConfig,
} from '../Shape';
import { DEFAULT_LIBRARY_SHAPE } from '../Shape';
import { AUTO_COLOR } from '../../engine/ContrastResolver';
import type { ShapeDefinition, LibraryShapeDefinition, LocalBox } from './ShapeLibraryTypes';
import { localToWorld, worldToLocal, getWorldCorners } from '../utils/localSpace';
import { renderLabel } from '../label/renderLabel';
import { measureFontText } from '../label/fontMeasure';
import { LIBRARY_LABEL_SPEC } from '../label/specs';
import type { LabelSpec, LabelOverflow } from '../label/LabelSpec';
import {
  renderShapeIcons,
  isIconOnlyMode,
  iconOnlyLabelOffsetY,
  centeredIconRenderSize,
} from '../../utils/iconRenderer';

/**
 * Structural view of the label + icon fields the factory reads. Core shapes
 * (rectangle, ellipse) and library shapes all carry these as optional fields.
 */
type FactoryShape = BaseShape & {
  label?: string;
  labelFontSize?: number;
  labelFontFamily?: string;
  labelColor?: string;
  labelBackground?: string;
  labelOffsetX?: number;
  labelOffsetY?: number;
  labelOverflow?: LabelOverflow;
  iconId?: string;
  icons?: IconConfig[];
};

/**
 * Create an offscreen canvas context for path hit testing, cached to avoid
 * creating too many contexts.
 */
let hitTestCanvas: CanvasRenderingContext2D | null = null;

function getHitTestContext(): CanvasRenderingContext2D {
  if (!hitTestCanvas) {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    hitTestCanvas = canvas.getContext('2d')!;
  }
  return hitTestCanvas;
}

/** The width of text in a CSS font, for the bounds of text drawn outside a shape. */
const measureOutsideText = measureFontText;

/**
 * Create a ShapeHandler from a ShapeDefinition.
 *
 * The generated handler provides rendering (fill/stroke/icon/label),
 * hit testing (box, path, or custom), bounds, handles, anchors, and in-place
 * label editing — defaulting to centered-box geometry and honoring any
 * geometry overrides the definition supplies.
 */
export function createShapeHandler<T extends Shape>(
  definition: ShapeDefinition<T>
): ShapeHandler<T> {
  const labelSpec: LabelSpec = definition.labelSpec ?? LIBRARY_LABEL_SPEC;

  /** A new shape of this definition, for one that has no `create` of its own. */
  const defaultShape = (position: Vec2, id: string): T =>
    ({
      id,
      type: definition.type,
      x: position.x,
      y: position.y,
      width: definition.metadata.defaultWidth,
      height: definition.metadata.defaultHeight,
      rotation: DEFAULT_LIBRARY_SHAPE.rotation,
      opacity: DEFAULT_LIBRARY_SHAPE.opacity,
      locked: DEFAULT_LIBRARY_SHAPE.locked,
      visible: DEFAULT_LIBRARY_SHAPE.visible,
      fill: definition.defaultFill !== undefined ? definition.defaultFill : DEFAULT_LIBRARY_SHAPE.fill,
      stroke: definition.defaultStroke ?? DEFAULT_LIBRARY_SHAPE.stroke,
      strokeWidth: DEFAULT_LIBRARY_SHAPE.strokeWidth,
    }) as unknown as T;

  /**
   * The standard label's box in the shape's own coordinates: the definition's
   * `labelBox`, or the shape's box.
   */
  const labelBoxOf = (
    width: number,
    height: number,
    shape: T,
  ): { cx: number; cy: number; width: number; height: number } => {
    const b = definition.labelBox?.(width, height, shape);
    if (!b) return { cx: 0, cy: 0, width, height };
    return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, width: b.maxX - b.minX, height: b.maxY - b.minY };
  };

  /**
   * The standard label's box when the definition puts it outside the shape
   * (an actor's name below the figure), so exports include it; else null.
   */
  const labelOutside = (shape: T): LocalBox | null => {
    const b = definition.labelBox;
    if (!b || definition.customLabelRendering || !(shape as FactoryShape).label) return null;
    const { width, height } = sizeOf(shape);
    const box = b(width, height, shape);
    const inside = box.minX >= -width / 2 && box.maxX <= width / 2 && box.minY >= -height / 2 && box.maxY <= height / 2;
    return inside ? null : box;
  };

  /** Resolve a shape's bounding-box size (defaults to width/height fields). */
  const sizeOf = (shape: T): { width: number; height: number } => {
    if (definition.getSize) return definition.getSize(shape);
    const s = shape as { width?: number; height?: number };
    return { width: s.width ?? 0, height: s.height ?? 0 };
  };

  return {
    render(ctx: CanvasRenderingContext2D, shape: T): void {
      const { width, height } = sizeOf(shape);
      const { x, y, rotation, fill, stroke, strokeWidth, opacity } = shape;
      const f = shape as FactoryShape;

      ctx.save();
      ctx.globalAlpha = opacity;
      ctx.translate(x, y);
      ctx.rotate(rotation);

      const path = definition.pathBuilder(width, height, shape);
      const iconOnly = isIconOnlyMode(f);
      // A hit-area path is never painted: the custom renderer draws the shape.
      const paintsPath = !iconOnly && !definition.pathIsHitArea;

      if (fill && paintsPath) {
        ctx.fillStyle = fill;
        ctx.fill(path);
      }
      if (stroke && strokeWidth > 0 && paintsPath) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = strokeWidth;
        ctx.stroke(path);
      }
      if (definition.customRender && !iconOnly) {
        definition.customRender(ctx, shape, path);
      }

      const halfWidth = width / 2;
      const halfHeight = height / 2;
      const hasIcon = f.iconId || (f.icons && f.icons.length > 0);
      if (hasIcon) {
        const defaultColor = stroke || '#333333';
        renderShapeIcons(ctx, f, { halfWidth, halfHeight }, defaultColor);
      }

      if (f.label && !definition.customLabelRendering) {
        const labelFontSize = f.labelFontSize || DEFAULT_LIBRARY_SHAPE.labelFontSize;
        // A *centred* icon (icon-only, or one positioned `center`) sits on the
        // shape centre, so a centred label would render straight through it.
        // Default the label to just below the icon, tracking the icon's rendered
        // size so it follows a resize. Corner/edge icons don't collide and get no
        // offset. A user-set `labelOffsetY` still wins (use `??` so an explicit 0
        // pulls the label back to centre).
        const centeredIconSize = centeredIconRenderSize(f, width, height);
        const defaultOffsetY =
          centeredIconSize !== null ? iconOnlyLabelOffsetY(centeredIconSize, labelFontSize) : 0;
        const box = labelBoxOf(width, height, shape);
        renderLabel(ctx, {
          text: f.label,
          spec: labelSpec,
          overflow: f.labelOverflow,
          boxWidth: box.width,
          boxHeight: box.height,
          fontSize: labelFontSize,
          fontFamily: f.labelFontFamily,
          color: f.labelColor || stroke || '#000000',
          background: f.labelBackground,
          offsetX: box.cx + (f.labelOffsetX || 0),
          offsetY: box.cy + (f.labelOffsetY ?? defaultOffsetY),
        });
      }

      ctx.restore();
    },

    hitTest(shape: T, worldPoint: Vec2): boolean {
      if (definition.customHitTest) return definition.customHitTest(shape, worldPoint);

      const local = worldToLocal(worldPoint, shape);
      const { width, height } = sizeOf(shape);

      if (definition.hitTestMode === 'bounds') {
        const hw = width / 2;
        const hh = height / 2;
        const sp = shape.strokeWidth / 2;
        return local.x >= -hw - sp && local.x <= hw + sp && local.y >= -hh - sp && local.y <= hh + sp;
      }

      const path = definition.pathBuilder(width, height, shape);
      const ctx = getHitTestContext();
      ctx.setTransform(1, 0, 0, 1, 0, 0);

      if (ctx.isPointInPath(path, local.x, local.y)) return true;
      if (shape.stroke && shape.strokeWidth > 0) {
        ctx.lineWidth = Math.max(shape.strokeWidth, 5);
        if (ctx.isPointInStroke(path, local.x, local.y)) return true;
      }
      return false;
    },

    isFrame(): boolean {
      return definition.frame === true;
    },

    getOutsideTextBounds(shape: T): Box | null {
      const local = definition.outsideTextBox?.(shape, measureOutsideText) ?? labelOutside(shape);
      if (!local) return null;
      // The box's corners in world coordinates (the shape may be rotated), then their bounds.
      const corners = [
        new Vec2(local.minX, local.minY),
        new Vec2(local.maxX, local.minY),
        new Vec2(local.maxX, local.maxY),
        new Vec2(local.minX, local.maxY),
      ].map((p) => localToWorld(p, shape));
      return new Box(
        Math.min(...corners.map((p) => p.x)),
        Math.min(...corners.map((p) => p.y)),
        Math.max(...corners.map((p) => p.x)),
        Math.max(...corners.map((p) => p.y)),
      );
    },

    getBounds(shape: T): Box {
      if (definition.customBounds) return definition.customBounds(shape);

      const { width, height } = sizeOf(shape);
      const corners = getWorldCorners(shape, width, height);

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const corner of corners) {
        minX = Math.min(minX, corner.x);
        minY = Math.min(minY, corner.y);
        maxX = Math.max(maxX, corner.x);
        maxY = Math.max(maxY, corner.y);
      }

      const padding = shape.strokeWidth / 2;
      return new Box(minX - padding, minY - padding, maxX + padding, maxY + padding);
    },

    getHandles(shape: T): Handle[] {
      if (definition.handles) return definition.handles(shape);

      const { width, height } = sizeOf(shape);
      const halfWidth = width / 2;
      const halfHeight = height / 2;
      const rotationHandleOffset = 30;

      const localHandles: Array<{ type: HandleType; x: number; y: number; cursor: string }> = [
        { type: 'top-left', x: -halfWidth, y: -halfHeight, cursor: 'nwse-resize' },
        { type: 'top', x: 0, y: -halfHeight, cursor: 'ns-resize' },
        { type: 'top-right', x: halfWidth, y: -halfHeight, cursor: 'nesw-resize' },
        { type: 'right', x: halfWidth, y: 0, cursor: 'ew-resize' },
        { type: 'bottom-right', x: halfWidth, y: halfHeight, cursor: 'nwse-resize' },
        { type: 'bottom', x: 0, y: halfHeight, cursor: 'ns-resize' },
        { type: 'bottom-left', x: -halfWidth, y: halfHeight, cursor: 'nesw-resize' },
        { type: 'left', x: -halfWidth, y: 0, cursor: 'ew-resize' },
        { type: 'rotation', x: 0, y: -halfHeight - rotationHandleOffset, cursor: 'grab' },
      ];

      const standardHandles: Handle[] = localHandles.map((h) => {
        const world = localToWorld(new Vec2(h.x, h.y), shape);
        return { type: h.type, x: world.x, y: world.y, cursor: h.cursor, metadata: { isStandard: true } };
      });

      if (definition.customHandles) {
        return [...standardHandles, ...definition.customHandles(shape)];
      }
      return standardHandles;
    },

    create(position: Vec2, id: string): T {
      const shape = definition.create ? definition.create(position, id) : defaultShape(position, id);
      // A new shape's label contrasts with its fill (DSK-30): an unset colour
      // starts as Automatic. A definition that draws its own label reads
      // `labelColor` itself, and keeps its own default.
      if (definition.customLabelRendering || (shape as FactoryShape).labelColor !== undefined) return shape;
      return { ...shape, labelColor: AUTO_COLOR } as T;
    },

    getAnchors(shape: T): Anchor[] {
      const { width, height } = sizeOf(shape);
      const anchorDefs = definition.dynamicAnchors
        ? definition.dynamicAnchors(shape, width, height)
        : definition.anchors;

      return anchorDefs.map((anchorDef) => {
        const localX = anchorDef.x(width, height);
        const localY = anchorDef.y(width, height);
        const world = localToWorld(new Vec2(localX, localY), shape);
        return { position: anchorDef.position, x: world.x, y: world.y };
      });
    },

    resolveAnchor(shape: T, position: AnchorPosition): Anchor | null {
      if (!definition.resolveAnchor) return null;
      const { width, height } = sizeOf(shape);
      const local = definition.resolveAnchor(shape, position, width, height);
      if (!local) return null;
      const world = localToWorld(new Vec2(local.x, local.y), shape);
      return { position, x: world.x, y: world.y };
    },

    labelPoint(shape: T): { x: number; y: number } | null {
      const box = labelOutside(shape);
      if (!box) return null;
      // The middle of the text: a label aligned left or right covers only its own width of the box.
      const f = shape as FactoryShape;
      const fontSize = f.labelFontSize || DEFAULT_LIBRARY_SHAPE.labelFontSize;
      const text = Math.min(box.maxX - box.minX, measureOutsideText(f.label ?? '', `${fontSize}px sans-serif`));
      const x =
        labelSpec.align === 'left'
          ? box.minX + text / 2
          : labelSpec.align === 'right'
            ? box.maxX - text / 2
            : (box.minX + box.maxX) / 2;
      const at = localToWorld(new Vec2(x, (box.minY + box.maxY) / 2), shape);
      return { x: at.x, y: at.y };
    },

    labelOnFill(shape: T) {
      // Centred inside the shape, on its fill: unless the definition draws its
      // own label, the shape is an icon with no fill, or the label was moved
      // out of the box.
      if (definition.customLabelRendering) return definition.textOnFill === true;
      if (labelSpec.placement.kind !== 'inside-centered') return false;
      const f = shape as FactoryShape;
      if (isIconOnlyMode(f)) return false;
      const { width, height } = sizeOf(shape);
      const box = labelBoxOf(width, height, shape);
      return (
        Math.abs(box.cx + (f.labelOffsetX ?? 0)) < width / 2 && Math.abs(box.cy + (f.labelOffsetY ?? 0)) < height / 2
      );
    },

    unsetLabelColor(shape: T) {
      // Text the definition draws on its fill takes the colour that reads on
      // that fill (textColorOn), as an Automatic colour does. A standard label,
      // and text drawn beside the shape (textColorBeside), take the outline's.
      if (definition.customLabelRendering && definition.textOnFill) return AUTO_COLOR;
      return shape.stroke || '#000000';
    },

    getLabelEditTarget(shape: T) {
      if (definition.customLabelRendering) return null;
      // A shape that takes no label (an initial node, a fork bar) offers no
      // editor, so a double-click doesn't put a name across the glyph. A label
      // already stored is still drawn.
      if (definition.metadata.supportsLabel === false) return null;
      const { width, height } = sizeOf(shape);
      const f = shape as FactoryShape;
      // On the label's own box: the title bar, or below the figure.
      const box = labelBoxOf(width, height, shape);
      const centre = localToWorld(new Vec2(box.cx, box.cy), shape);
      return {
        field: 'label' as const,
        worldRect: { cx: centre.x, cy: centre.y, width: box.width, height: box.height },
        fontSize: f.labelFontSize || DEFAULT_LIBRARY_SHAPE.labelFontSize,
        // As the label is drawn: a frame's title is edited from the left (DSK-238).
        align: labelSpec.align ?? 'center',
        rotation: shape.rotation,
      };
    },
  };
}

/**
 * Library-shape specialization. The ~40 built-in library shapes register
 * through this entry point.
 */
export function createLibraryShapeHandler(
  definition: LibraryShapeDefinition
): ShapeHandler<LibraryShape> {
  return createShapeHandler(definition);
}
