import { BaseTool, ToolContext } from './Tool';
import { NormalizedPointerEvent } from '../InputHandler';
import { Vec2 } from '../../math/Vec2';
import { ToolType } from '../../store/sessionStore';
import { ConnectorShape, DEFAULT_CONNECTOR, Anchor, AnchorPosition, Shape, isConnector, isGroup } from '../../shapes/Shape';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import { getAdaptiveBudget } from '../../platform/adaptiveBudget';
import { nanoid } from 'nanoid';
import { calculateConnectorWaypoints } from '../OrthogonalRouter';
import { useSettingsStore } from '../../store/settingsStore';

/**
 * State machine states for the ConnectorTool.
 */
type ConnectorState = 'idle' | 'drawing';

/**
 * Distance threshold for snapping to anchors (in screen pixels), before the
 * touch scale: a finger gets `hitTargetScale` times more, as the canvas's other
 * grab zones do (JP-101, DSK-283).
 */
const ANCHOR_SNAP_DISTANCE = 15;

/** Anchor dot radii in screen pixels (plain, highlighted), before the touch scale. */
const ANCHOR_DOT_RADIUS = 5;
const ANCHOR_DOT_RADIUS_HOVERED = 8;
/** The drawn end marker's radius in screen pixels, before the touch scale. */
const END_MARKER_RADIUS = 6;

/** Where one end of a connector attaches. */
interface EndTarget {
  shapeId: string;
  anchor: Anchor;
  /** Caught by the shape's body rather than a dot: its side follows the other end. */
  byBody: boolean;
}

/** The touch scale for grab zones and dots (1 with a mouse). */
const touchScale = (): number => getAdaptiveBudget().hitTargetScale;

/**
 * A shape's side anchor nearest a point (DSK-283): where a connector caught by
 * the shape's body leaves or arrives, facing the other end. The centre anchor
 * is left out, because a connector attached there runs into the middle of the
 * shape; a shape with only a centre anchor uses that.
 */
function sideAnchorToward(shape: Shape, toward: Vec2): Anchor | null {
  if (!shapeRegistry.hasHandler(shape.type)) return null;
  const handler = shapeRegistry.getHandler(shape.type);
  if (!handler.getAnchors) return null;
  const anchors = handler.getAnchors(shape);
  const sides = anchors.filter((anchor) => anchor.position !== 'center');
  let best: Anchor | null = null;
  let bestDistance = Infinity;
  for (const anchor of sides.length > 0 ? sides : anchors) {
    const distance = Vec2.distance(new Vec2(anchor.x, anchor.y), toward);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = anchor;
    }
  }
  return best;
}

/** A shape's centre, from its centre anchor where it has one. */
function centreOf(shape: Shape): Vec2 {
  if (shapeRegistry.hasHandler(shape.type)) {
    const centre = shapeRegistry.getHandler(shape.type).getAnchors?.(shape).find((a) => a.position === 'center');
    if (centre) return new Vec2(centre.x, centre.y);
  }
  return new Vec2(shape.x, shape.y);
}

/**
 * Connector tool for creating connectors between shapes.
 *
 * Features:
 * - Shows anchor points when hovering over shapes
 * - Click on anchor to start drawing a connector
 * - Drag to another anchor to connect shapes
 * - Click on empty space for floating endpoints
 */
export class ConnectorTool extends BaseTool {
  readonly type: ToolType = 'connector';
  readonly name = 'Connector';
  readonly shortcut = 'c';

  private state: ConnectorState = 'idle';

  // Start point of the connector being drawn
  private startPoint: Vec2 | null = null;
  private startShapeId: string | null = null;
  private startAnchor: AnchorPosition = 'center';
  /** The start was caught by its shape's body: it leaves on the side facing the end. */
  private startByBody = false;

  // Current end point (during drawing)
  private endPoint: Vec2 | null = null;
  private hoveredShapeId: string | null = null;
  private hoveredAnchor: Anchor | null = null;

  onActivate(ctx: ToolContext): void {
    ctx.setCursor('crosshair');
  }

  onDeactivate(ctx: ToolContext): void {
    this.resetState();
    ctx.setCursor('default');
    ctx.setIsInteracting(false);
  }

  onPointerDown(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (event.button !== 'left') return;

    if (this.state === 'idle') {
      // Start drawing a connector
      this.startDrawing(event.worldPoint, event.screenPoint, ctx);
    }
  }

  onPointerMove(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (this.state === 'drawing') {
      this.updateEnd(event.worldPoint, event.screenPoint, ctx);
      ctx.requestRender();
    } else {
      // In idle mode, show where a press would start: a dot, or the side of
      // the shape under the pointer.
      const target = this.findTarget(event.worldPoint, event.screenPoint, ctx);
      const prevHovered = this.hoveredAnchor;

      if (target) {
        this.hoveredShapeId = target.shapeId;
        this.hoveredAnchor = target.anchor;
      } else {
        this.hoveredShapeId = null;
        this.hoveredAnchor = null;
      }

      // Only re-render if hover state changed
      if (prevHovered !== this.hoveredAnchor) {
        ctx.requestRender();
      }
    }
  }

  onPointerUp(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (event.button !== 'left') return;

    if (this.state === 'drawing') {
      // Where the finger or pointer lifts decides, even without a last move.
      this.updateEnd(event.worldPoint, event.screenPoint, ctx);
      this.finishDrawing(event.worldPoint, ctx);
    }
  }

  onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
    // Escape to cancel drawing
    if (event.key === 'Escape' && this.state === 'drawing') {
      this.resetState();
      ctx.setIsInteracting(false);
      ctx.requestRender();
      return true;
    }
    return false;
  }

  renderOverlay(ctx2d: CanvasRenderingContext2D, toolCtx: ToolContext): void {
    const camera = toolCtx.camera;

    // Draw anchor points on shapes
    this.drawAnchorPoints(ctx2d, toolCtx);

    // Draw the connector being created
    if (this.state === 'drawing' && this.startPoint && this.endPoint) {
      const startScreen = camera.worldToScreen(this.startPoint);
      const endScreen = camera.worldToScreen(this.endPoint);

      ctx2d.save();

      // Draw line
      ctx2d.strokeStyle = '#2196f3';
      ctx2d.lineWidth = 2;
      ctx2d.setLineDash([5, 5]);
      ctx2d.beginPath();
      ctx2d.moveTo(startScreen.x, startScreen.y);
      ctx2d.lineTo(endScreen.x, endScreen.y);
      ctx2d.stroke();

      // Draw end point indicator
      ctx2d.fillStyle = this.hoveredAnchor ? '#2196f3' : '#ffffff';
      ctx2d.strokeStyle = '#2196f3';
      ctx2d.lineWidth = 2;
      ctx2d.setLineDash([]);
      ctx2d.beginPath();
      ctx2d.arc(endScreen.x, endScreen.y, END_MARKER_RADIUS * touchScale(), 0, Math.PI * 2);
      ctx2d.fill();
      ctx2d.stroke();

      ctx2d.restore();
    }
  }

  private startDrawing(worldPoint: Vec2, screenPoint: Vec2, ctx: ToolContext): void {
    // A dot within reach, or the shape under the press (DSK-283). The same
    // search as the end's, so a grouped shape's anchors count here too.
    const target = this.findTarget(worldPoint, screenPoint, ctx);

    if (target) {
      this.startShapeId = target.shapeId;
      this.startAnchor = target.anchor.position;
      this.startPoint = new Vec2(target.anchor.x, target.anchor.y);
      this.startByBody = target.byBody;
    } else {
      this.startShapeId = null;
      this.startAnchor = 'center';
      this.startPoint = worldPoint;
      this.startByBody = false;
    }

    this.endPoint = worldPoint;
    this.state = 'drawing';
    ctx.setIsInteracting(true);
    ctx.requestRender();
  }

  private finishDrawing(worldPoint: Vec2, ctx: ToolContext): void {
    if (!this.startPoint) {
      this.resetState();
      return;
    }

    // Check minimum distance
    const distance = Vec2.distance(this.startPoint, this.endPoint || worldPoint);
    if (distance < 10) {
      this.resetState();
      ctx.setIsInteracting(false);
      ctx.requestRender();
      return;
    }

    // Apply the last-used connector style (routing + semantic type + ERD
    // cardinality). This is remembered memory, updated by the toolbar connector
    // dropdown — there is no configured default.
    const lastConnector = useSettingsStore.getState().lastConnector;

    // Create the connector
    const connector: ConnectorShape = {
      id: nanoid(),
      type: 'connector',
      x: this.startPoint.x,
      y: this.startPoint.y,
      x2: this.endPoint ? this.endPoint.x : worldPoint.x,
      y2: this.endPoint ? this.endPoint.y : worldPoint.y,
      rotation: 0,
      opacity: DEFAULT_CONNECTOR.opacity,
      locked: false,
      visible: true,
      fill: DEFAULT_CONNECTOR.fill,
      stroke: DEFAULT_CONNECTOR.stroke,
      strokeWidth: DEFAULT_CONNECTOR.strokeWidth,
      startShapeId: this.startShapeId,
      startAnchor: this.startAnchor,
      endShapeId: this.hoveredShapeId,
      endAnchor: this.hoveredAnchor?.position || 'center',
      startArrow: DEFAULT_CONNECTOR.startArrow,
      endArrow: DEFAULT_CONNECTOR.endArrow,
      routingMode: lastConnector.routingMode,
      connectorType: lastConnector.connectorType,
      startCardinality: lastConnector.startCardinality,
      endCardinality: lastConnector.endCardinality,
    };

    // Calculate initial waypoints for orthogonal routing
    if (connector.routingMode === 'orthogonal') {
      const shapes = ctx.getShapes();
      connector.waypoints = calculateConnectorWaypoints(connector, shapes) ?? [];
    }

    ctx.pushHistory('Create connector');
    ctx.addShape(connector);
    ctx.select([connector.id]);

    this.resetState();
    ctx.setIsInteracting(false);
    ctx.requestRender();
  }

  /**
   * What a press or release here attaches to: the nearest anchor dot within
   * reach, else the shape under the point, which counts as a whole (DSK-283):
   * the guide's "drag from one shape to another". While drawing, the start's
   * shape is never a target, so a shape doesn't connect to itself.
   */
  private findTarget(worldPoint: Vec2, screenPoint: Vec2, ctx: ToolContext): EndTarget | null {
    const dot = this.findNearestAnchor(worldPoint, screenPoint, ctx);
    if (dot) return { ...dot, byBody: false };

    const hit = ctx.hitTester.hitTestPoint(worldPoint, ctx.getShapes(), ctx.getShapeOrder());
    const shape = hit.shape;
    if (!shape || !hit.id || shape.visible === false || isConnector(shape) || isGroup(shape)) return null;
    if (this.state === 'drawing' && hit.id === this.startShapeId) return null;
    const anchor = sideAnchorToward(shape, worldPoint);
    return anchor ? { shapeId: hit.id, anchor, byBody: true } : null;
  }

  /**
   * Follow the pointer with the connector's end. An end caught by a shape's
   * body arrives on the side facing the start, and a start caught that way
   * leaves on the side facing the end, so the line runs between facing sides.
   */
  private updateEnd(worldPoint: Vec2, screenPoint: Vec2, ctx: ToolContext): void {
    const shapes = ctx.getShapes();
    const target = this.findTarget(worldPoint, screenPoint, ctx);
    const startShape = this.startShapeId ? shapes[this.startShapeId] : undefined;

    if (target) {
      const endShape = shapes[target.shapeId];
      const facing = this.startPoint ?? worldPoint;
      const anchor =
        target.byBody && endShape
          ? (sideAnchorToward(endShape, startShape ? centreOf(startShape) : facing) ?? target.anchor)
          : target.anchor;
      this.hoveredShapeId = target.shapeId;
      this.hoveredAnchor = anchor;
      this.endPoint = new Vec2(anchor.x, anchor.y);
    } else {
      this.hoveredShapeId = null;
      this.hoveredAnchor = null;
      this.endPoint = worldPoint;
    }

    if (this.startByBody && startShape) {
      const endShape = this.hoveredShapeId ? shapes[this.hoveredShapeId] : undefined;
      const side = sideAnchorToward(startShape, endShape ? centreOf(endShape) : this.endPoint);
      if (side) {
        this.startAnchor = side.position;
        this.startPoint = new Vec2(side.x, side.y);
      }
    }
  }

  private findNearestAnchor(
    _worldPoint: Vec2,
    screenPoint: Vec2,
    ctx: ToolContext
  ): { shapeId: string; anchor: Anchor } | null {
    const shapes = ctx.getShapes();
    let bestResult: { shapeId: string; anchor: Anchor } | null = null;
    let bestDistance = ANCHOR_SNAP_DISTANCE * touchScale();

    // Helper to recursively find anchors, including inside groups
    const findAnchorsInShape = (shapeId: string) => {
      // Don't connect to the shape we're starting from (for end point)
      if (this.state === 'drawing' && shapeId === this.startShapeId) return;

      const shape = shapes[shapeId];
      if (!shape || isConnector(shape)) return;

      // For groups, recursively check children
      if (isGroup(shape)) {
        for (const childId of shape.childIds) {
          findAnchorsInShape(childId);
        }
        return;
      }

      const handler = shapeRegistry.getHandler(shape.type);
      if (!handler.getAnchors) return;

      const anchors = handler.getAnchors(shape);
      for (const anchor of anchors) {
        // Calculate distance in screen pixels
        const anchorScreen = ctx.camera.worldToScreen(new Vec2(anchor.x, anchor.y));
        const screenDistance = Vec2.distance(anchorScreen, screenPoint);

        if (screenDistance < bestDistance) {
          bestDistance = screenDistance;
          bestResult = { shapeId, anchor };
        }
      }
    };

    for (const shapeId of ctx.getShapeOrder()) {
      findAnchorsInShape(shapeId);
    }

    return bestResult;
  }

  private drawAnchorPoints(ctx2d: CanvasRenderingContext2D, toolCtx: ToolContext): void {
    const camera = toolCtx.camera;
    const shapes = toolCtx.getShapes();

    ctx2d.save();

    // Helper to recursively draw anchors, including inside groups
    const drawAnchorsForShape = (shapeId: string) => {
      const shape = shapes[shapeId];
      if (!shape || isConnector(shape)) return;

      // For groups, recursively draw children's anchors
      if (isGroup(shape)) {
        for (const childId of shape.childIds) {
          drawAnchorsForShape(childId);
        }
        return;
      }

      const handler = shapeRegistry.getHandler(shape.type);
      if (!handler.getAnchors) return;

      const anchors = handler.getAnchors(shape);
      for (const anchor of anchors) {
        const screenPos = camera.worldToScreen(new Vec2(anchor.x, anchor.y));

        // Highlight hovered anchor
        const isHovered =
          this.hoveredShapeId === shapeId &&
          this.hoveredAnchor?.position === anchor.position;

        // Bigger under a finger (DSK-283).
        ctx2d.beginPath();
        ctx2d.arc(
          screenPos.x,
          screenPos.y,
          (isHovered ? ANCHOR_DOT_RADIUS_HOVERED : ANCHOR_DOT_RADIUS) * touchScale(),
          0,
          Math.PI * 2,
        );

        if (isHovered) {
          ctx2d.fillStyle = '#2196f3';
          ctx2d.fill();
          ctx2d.strokeStyle = '#ffffff';
          ctx2d.lineWidth = 2;
          ctx2d.stroke();
        } else {
          ctx2d.fillStyle = 'rgba(33, 150, 243, 0.3)';
          ctx2d.fill();
          ctx2d.strokeStyle = '#2196f3';
          ctx2d.lineWidth = 1;
          ctx2d.stroke();
        }
      }
    };

    for (const shapeId of toolCtx.getShapeOrder()) {
      drawAnchorsForShape(shapeId);
    }

    ctx2d.restore();
  }

  private resetState(): void {
    this.state = 'idle';
    this.startPoint = null;
    this.startShapeId = null;
    this.startAnchor = 'center';
    this.startByBody = false;
    this.endPoint = null;
    this.hoveredShapeId = null;
    this.hoveredAnchor = null;
  }
}
