/**
 * The Pen (DSK-236): freehand ink on the canvas.
 *
 * A stroke follows the pointer while it's down: mouse, touch or a pen, whose
 * pressure it keeps. Between frames a browser can batch several pointer
 * positions into one event; all of them are taken, so a fast stroke stays
 * smooth. While drawing, the stroke shows in the overlay; when the pen lifts,
 * it is simplified and written once, as one shape: one undo step and one
 * update to a shared document. The Pen stays on for the next stroke. A stroke
 * whose lift never came (a pinch begun mid-stroke swallows it) is written as
 * far as it went when the next press comes; Escape, or picking another tool,
 * drops a stroke still open.
 */
import { nanoid } from 'nanoid';
import { BaseTool } from './Tool';
import type { ToolContext } from './Tool';
import type { NormalizedPointerEvent } from '../InputHandler';
import type { ToolType } from '../../store/sessionStore';
import { Vec2 } from '../../math/Vec2';
import {
  DEFAULT_PEN_SIZE,
  outlineOf,
  pathOfOutline,
  simplifyInk,
  strokeFromInk,
  type InkPoint,
} from '../../shapes/PenStroke';

/** Screen pixels a pointer must move before its next position counts. */
const MIN_STEP_PX = 0.75;

/** The ink the live stroke shows in until it's written: the theme's text colour. */
function liveInk(): string {
  if (typeof document === 'undefined') return '#1f2937';
  const value = getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim();
  return value || '#1f2937';
}

export class PenTool extends BaseTool {
  readonly type: ToolType = 'pen';
  readonly name = 'Pen';
  readonly shortcut = 'p';

  private points: InkPoint[] = [];
  private pointerId: number | null = null;
  private withPressure = false;
  private lastScreen: Vec2 | null = null;
  private ink = '#1f2937';

  override onActivate(ctx: ToolContext): void {
    ctx.setCursor('crosshair');
  }

  override onDeactivate(ctx: ToolContext): void {
    // Dropped, not written: this also runs when the canvas goes away
    // (ToolManager.destroy), and by then the store may hold another document.
    this.reset();
    ctx.setCursor('default');
    ctx.setIsInteracting(false);
    ctx.requestRender();
  }

  onPointerDown(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (event.button !== 'left') return;
    // A stroke still open lost its lift: the input handler gives a tool no
    // second press while one is down, but a pinch begun mid-stroke swallows
    // the drawing finger's lift. Write it as far as it went, then start anew.
    if (this.pointerId !== null) this.finish(ctx);
    this.pointerId = event.pointerId;
    this.withPressure = event.originalEvent?.pointerType === 'pen';
    this.ink = liveInk();
    this.points = [];
    this.lastScreen = null;
    this.add(event.screenPoint, event.pressure, ctx);
    ctx.setIsInteracting(true);
    ctx.requestRender();
  }

  onPointerMove(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (this.pointerId === null || event.pointerId !== this.pointerId) return;
    // The batched positions since the last event, in the canvas's coordinates.
    const original = event.originalEvent;
    const batch = original?.getCoalescedEvents?.() ?? [];
    if (batch.length > 1 && original) {
      const dx = original.clientX - event.screenPoint.x;
      const dy = original.clientY - event.screenPoint.y;
      for (const e of batch) {
        this.add(new Vec2(e.clientX - dx, e.clientY - dy), pressureOf(e, event.pressure), ctx);
      }
    } else {
      this.add(event.screenPoint, event.pressure, ctx);
    }
    ctx.requestRender();
  }

  onPointerUp(event: NormalizedPointerEvent, ctx: ToolContext): void {
    if (this.pointerId === null || event.pointerId !== this.pointerId) return;
    this.finish(ctx);
  }

  /** Write the stroke drawn so far, simplified, as one shape. */
  private finish(ctx: ToolContext): void {
    const points = simplifyInk(this.points);
    this.reset();
    ctx.setIsInteracting(false);
    if (points.length > 0) {
      const shape = strokeFromInk(points, { id: nanoid(), size: DEFAULT_PEN_SIZE, pressure: this.withPressure });
      ctx.pushHistory('Draw');
      ctx.addShape(shape);
      ctx.spatialIndex.insert(shape);
    }
    ctx.requestRender();
  }

  override onKeyDown(event: KeyboardEvent, ctx: ToolContext): boolean {
    if (event.key !== 'Escape' || this.pointerId === null) return false;
    // Escape mid-stroke drops it.
    this.reset();
    ctx.setIsInteracting(false);
    ctx.requestRender();
    return true;
  }

  override renderOverlay(ctx2d: CanvasRenderingContext2D, toolCtx: ToolContext): void {
    if (this.pointerId === null || this.points.length === 0) return;
    const zoom = toolCtx.camera.zoom;
    const ink: Array<[number, number, number]> = this.points.map((p) => {
      const s = toolCtx.camera.worldToScreen(new Vec2(p.x, p.y));
      return [s.x, s.y, p.pressure];
    });
    ctx2d.save();
    ctx2d.fillStyle = this.ink;
    ctx2d.fill(pathOfOutline(outlineOf(ink, DEFAULT_PEN_SIZE * zoom, this.withPressure)));
    ctx2d.restore();
  }

  /** Take a position (screen coordinates) unless it's too close to the last one. */
  private add(screen: Vec2, pressure: number, ctx: ToolContext): void {
    if (this.lastScreen && Math.hypot(screen.x - this.lastScreen.x, screen.y - this.lastScreen.y) < MIN_STEP_PX) return;
    this.lastScreen = screen;
    const world = ctx.camera.screenToWorld(screen);
    this.points.push({ x: world.x, y: world.y, pressure });
  }

  private reset(): void {
    this.points = [];
    this.pointerId = null;
    this.lastScreen = null;
  }
}

/** A batched event's pressure; a mouse reports none, so it takes the event's own. */
function pressureOf(e: PointerEvent, fallback: number): number {
  return e.pointerType === 'mouse' || !(e.pressure > 0) ? fallback : e.pressure;
}
