/**
 * LibraryShapeTool - Generic tool for creating library shapes.
 *
 * This tool extends DragToCreateTool and is parameterized with a
 * LibraryShapeDefinition to create any library shape type (diamond,
 * terminator, hexagon, etc.).
 */

import { ToolContext } from './Tool';
import { DragToCreateTool, DragRect } from './DragToCreateTool';
import { Vec2 } from '../../math/Vec2';
import { ToolType } from '../../store/sessionStore';
import type { Shape } from '../../shapes/Shape';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import type { LibraryShapeDefinition } from '../../shapes/library/ShapeLibraryTypes';
import { FRAME_TYPE } from '../../shapes/library/frameShape';
import { orderForNewFrame, titledIfFrame } from '../../shapes/frames';

/**
 * Generic tool for creating library shapes.
 *
 * Features:
 * - Click and drag to create the shape
 * - Preview shape path while drawing
 * - Hold Shift to constrain to square aspect ratio
 * - Escape to cancel creation
 * - Automatically selects created shape and switches to Select tool
 */
export class LibraryShapeTool extends DragToCreateTool {
  readonly type: ToolType;
  readonly name: string;
  // Note: Library shapes don't have keyboard shortcuts by default
  // as there are too many shapes to assign unique shortcuts

  private definition: LibraryShapeDefinition;

  constructor(definition: LibraryShapeDefinition) {
    super();
    this.definition = definition;
    this.type = definition.type;
    this.name = definition.metadata.name;
  }

  /**
   * Create a LibraryShape from the drag rectangle: its handler's new shape
   * (the one place a new shape's defaults live, DSK-30), at the dragged size.
   * The library registers each handler before its tool exists.
   */
  protected createShape(rect: DragRect, id: string, ctx: ToolContext): Shape {
    const shape = shapeRegistry
      .getHandler(this.definition.type)
      .create(new Vec2(rect.centerX, rect.centerY), id);
    const sized = { ...shape, width: rect.width, height: rect.height } as Shape;
    // A frame is titled after the frames already on the page (DSK-238).
    return this.definition.type === FRAME_TYPE ? titledIfFrame(sized, ctx.getShapes()) : sized;
  }

  /** A frame drawn around shapes goes just behind them, so it never covers them (DSK-238). */
  protected afterAdd(id: string, ctx: ToolContext): void {
    if (this.definition.type !== FRAME_TYPE) return;
    const order = orderForNewFrame(ctx.getShapeOrder(), ctx.getShapes(), id);
    if (order) ctx.reorderShapes(order);
  }

  /**
   * Render the path-based shape preview.
   */
  protected renderPreview(
    ctx2d: CanvasRenderingContext2D,
    toolCtx: ToolContext,
    rect: DragRect
  ): void {
    const camera = toolCtx.camera;

    // Convert world center to screen coordinates
    const screenCenter = camera.worldToScreen(new Vec2(rect.centerX, rect.centerY));

    // Scale dimensions to screen space
    const screenWidth = rect.width * camera.zoom;
    const screenHeight = rect.height * camera.zoom;

    ctx2d.save();

    // Translate to screen center position
    ctx2d.translate(screenCenter.x, screenCenter.y);

    // Build the path at screen scale
    const path = this.definition.pathBuilder(screenWidth, screenHeight);

    // Draw preview shape
    ctx2d.fillStyle = 'rgba(74, 144, 217, 0.3)';
    ctx2d.fill(path);

    ctx2d.strokeStyle = '#4a90d9';
    ctx2d.lineWidth = 2;
    ctx2d.setLineDash([]);
    ctx2d.stroke(path);

    ctx2d.restore();
  }

  /**
   * Override calculateRect to support aspectRatioLocked from metadata.
   */
  protected calculateRect(): DragRect | null {
    if (!this.startPoint || !this.currentPoint) return null;

    let width = Math.abs(this.currentPoint.x - this.startPoint.x);
    let height = Math.abs(this.currentPoint.y - this.startPoint.y);

    // Constrain to square if shift is held or shape has locked aspect ratio
    if (this.isShiftHeld || this.definition.metadata.aspectRatioLocked) {
      const size = Math.max(width, height);
      width = size;
      height = size;
    }

    // Calculate corner positions based on drag direction
    const left =
      this.currentPoint.x >= this.startPoint.x
        ? this.startPoint.x
        : this.startPoint.x - width;
    const top =
      this.currentPoint.y >= this.startPoint.y
        ? this.startPoint.y
        : this.startPoint.y - height;

    return {
      centerX: left + width / 2,
      centerY: top + height / 2,
      width,
      height,
    };
  }
}
