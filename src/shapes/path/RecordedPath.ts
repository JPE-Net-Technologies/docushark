/**
 * A `Path2D` that remembers how it was built (DSK-44).
 *
 * A native `Path2D` is opaque: nothing can read its segments back, so a path
 * a shape builds can only ever be drawn on a real canvas. On jsPDF's
 * `context2d` or an SVG context, `ctx.fill(path)` draws nothing. A
 * `RecordedPath` is a real `Path2D` (the screen draws and hit-tests it
 * natively, as before) that also keeps its commands, so `replayPath` can draw
 * the same geometry anywhere that has the path methods.
 *
 * Shapes build their paths with `new RecordedPath()`; nothing else changes.
 * Recording costs allocations on every frame (about 55% more time building
 * 10,000 paths), and the screen never needs it, so a path records only while
 * `withPathRecording` runs: the export code wraps its drawing in it.
 */

export type PathCommand =
  | ['moveTo', number, number]
  | ['lineTo', number, number]
  | ['closePath']
  | ['quadraticCurveTo', number, number, number, number]
  | ['bezierCurveTo', number, number, number, number, number, number]
  | ['arc', number, number, number, number, number, boolean]
  | ['arcTo', number, number, number, number, number]
  | ['ellipse', number, number, number, number, number, number, number, boolean]
  | ['rect', number, number, number, number];

/** Where `Path2D` exists natively (browsers); the test setup provides a stub. */
const NativePath2D: typeof Path2D =
  typeof Path2D !== 'undefined' ? Path2D : (class {} as unknown as typeof Path2D);
const hasNative = typeof Path2D !== 'undefined';

/** How many `withPathRecording` calls are running. */
let recording = 0;

/**
 * Run `draw` with the paths built during it recording their commands, for a
 * surface that replays them (jsPDF, SVG). Synchronous: a path built after an
 * `await` inside `draw` would not record.
 */
export function withPathRecording<T>(draw: () => T): T {
  recording++;
  try {
    return draw();
  } finally {
    recording--;
  }
}

/** Whether paths built now record their commands (an export is drawing). */
export function isRecordingPaths(): boolean {
  return recording > 0;
}

export class RecordedPath extends NativePath2D {
  /** The commands, when built inside `withPathRecording`; null otherwise. */
  readonly commands: PathCommand[] | null = recording > 0 ? [] : null;

  override moveTo(x: number, y: number): void {
    this.commands?.push(['moveTo', x, y]);
    if (hasNative) super.moveTo(x, y);
  }

  override lineTo(x: number, y: number): void {
    this.commands?.push(['lineTo', x, y]);
    if (hasNative) super.lineTo(x, y);
  }

  override closePath(): void {
    this.commands?.push(['closePath']);
    if (hasNative) super.closePath();
  }

  override quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.commands?.push(['quadraticCurveTo', cpx, cpy, x, y]);
    if (hasNative) super.quadraticCurveTo(cpx, cpy, x, y);
  }

  override bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    this.commands?.push(['bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y]);
    if (hasNative) super.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
  }

  override arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void {
    this.commands?.push(['arc', x, y, radius, startAngle, endAngle, counterclockwise === true]);
    if (hasNative) super.arc(x, y, radius, startAngle, endAngle, counterclockwise);
  }

  override arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    this.commands?.push(['arcTo', x1, y1, x2, y2, radius]);
    if (hasNative) super.arcTo(x1, y1, x2, y2, radius);
  }

  override ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void {
    this.commands?.push(['ellipse', x, y, radiusX, radiusY, rotation, startAngle, endAngle, counterclockwise === true]);
    if (hasNative) super.ellipse(x, y, radiusX, radiusY, rotation, startAngle, endAngle, counterclockwise);
  }

  override rect(x: number, y: number, w: number, h: number): void {
    this.commands?.push(['rect', x, y, w, h]);
    if (hasNative) super.rect(x, y, w, h);
  }
}

/** The path-building methods a replay needs; `arcTo` and `ellipse` only when not shimmed. */
export interface PathTarget {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  rect(x: number, y: number, w: number, h: number): void;
  arcTo?(x1: number, y1: number, x2: number, y2: number, radius: number): void;
  ellipse?(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void;
}

export interface ReplayOptions {
  /** Draw `arcTo` as a line and a cubic, for a target without it (jsPDF's context2d). */
  shimArcTo?: boolean;
  /** Draw `ellipse` as cubics, for a target without it (jsPDF's context2d). */
  shimEllipse?: boolean;
  /**
   * Draw `arc` as cubics too, for a target whose `arc` ignores the transform's
   * rotation and shape (jsPDF's context2d turns neither the angles nor the
   * radius with it). Cubics are points, which every transform moves exactly.
   */
  shimArc?: boolean;
}

/**
 * Draw `path`'s commands onto `target`. Callers begin the path on the target
 * themselves (`beginPath`) and fill, stroke or clip it after. Returns where
 * the path leaves the current point.
 */
export function replayPath(path: RecordedPath, target: PathTarget, options: ReplayOptions = {}): [number, number] {
  if (!path.commands) {
    throw new Error('replayPath: this path was built outside withPathRecording(), so it has nothing to replay');
  }
  // The current point and the start of the current subpath, which the shims need.
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  // Whether there is a subpath to continue: `arcTo` and `ellipse` start one
  // where there isn't, as the canvas does.
  let open = false;
  for (const cmd of path.commands) {
    const wasOpen = open;
    switch (cmd[0]) {
      case 'moveTo':
        target.moveTo(cmd[1], cmd[2]);
        [cx, cy, sx, sy] = [cmd[1], cmd[2], cmd[1], cmd[2]];
        break;
      case 'lineTo':
        target.lineTo(cmd[1], cmd[2]);
        [cx, cy] = [cmd[1], cmd[2]];
        break;
      case 'closePath':
        target.closePath();
        [cx, cy] = [sx, sy];
        break;
      case 'quadraticCurveTo':
        target.quadraticCurveTo(cmd[1], cmd[2], cmd[3], cmd[4]);
        [cx, cy] = [cmd[3], cmd[4]];
        break;
      case 'bezierCurveTo':
        target.bezierCurveTo(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]);
        [cx, cy] = [cmd[5], cmd[6]];
        break;
      case 'arc': {
        const [, x, y, r, start, end, ccw] = cmd;
        if (options.shimArc) ellipseCurves(target, x, y, r, r, 0, start, end, ccw, wasOpen);
        else target.arc(x, y, r, start, end, ccw);
        [cx, cy] = [x + r * Math.cos(end), y + r * Math.sin(end)];
        break;
      }
      case 'arcTo': {
        const [, x1, y1, x2, y2, r] = cmd;
        if (!wasOpen) {
          // No subpath yet: the canvas starts one at the corner.
          target.moveTo(x1, y1);
          [cx, cy, sx, sy] = [x1, y1, x1, y1];
        }
        if (options.shimArcTo || !target.arcTo) {
          [cx, cy] = arcToCurves(target, cx, cy, x1, y1, x2, y2, r);
        } else {
          target.arcTo(x1, y1, x2, y2, r);
          [cx, cy] = arcToEnd(cx, cy, x1, y1, x2, y2, r);
        }
        break;
      }
      case 'ellipse': {
        const [, x, y, rx, ry, rotation, start, end, ccw] = cmd;
        if (options.shimEllipse || !target.ellipse) {
          ellipseCurves(target, x, y, rx, ry, rotation, start, end, ccw, wasOpen);
        } else {
          target.ellipse(x, y, rx, ry, rotation, start, end, ccw);
        }
        [cx, cy] = ellipsePoint(x, y, rx, ry, rotation, end);
        break;
      }
      case 'rect':
        target.rect(cmd[1], cmd[2], cmd[3], cmd[4]);
        // A rect is its own closed subpath; the current point is its corner.
        [cx, cy, sx, sy] = [cmd[1], cmd[2], cmd[1], cmd[2]];
        break;
    }
    // Every command but a closePath on nothing leaves a subpath to continue.
    if (cmd[0] !== 'closePath') open = true;
  }
  return [cx, cy];
}

/** Where `arcTo` leaves the current point: its second tangent point (or the corner, when degenerate). */
function arcToEnd(cx: number, cy: number, x1: number, y1: number, x2: number, y2: number, r: number): [number, number] {
  const t = arcToTangents(cx, cy, x1, y1, x2, y2, r);
  return t ? t.t2 : [x1, y1];
}

interface ArcToTangents {
  t1: [number, number];
  t2: [number, number];
  /** Unit vectors from the corner toward the current point and toward (x2, y2). */
  u1: [number, number];
  u2: [number, number];
  /** The angle between them at the corner. */
  angle: number;
}

function arcToTangents(
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
): ArcToTangents | null {
  const v1x = cx - x1;
  const v1y = cy - y1;
  const v2x = x2 - x1;
  const v2y = y2 - y1;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (r <= 0 || l1 === 0 || l2 === 0) return null;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
  const angle = Math.acos(cos);
  // Collinear: the canvas draws a straight line to the corner.
  if (angle < 1e-9 || Math.PI - angle < 1e-9) return null;
  const d = r / Math.tan(angle / 2);
  const u1: [number, number] = [v1x / l1, v1y / l1];
  const u2: [number, number] = [v2x / l2, v2y / l2];
  return {
    t1: [x1 + u1[0] * d, y1 + u1[1] * d],
    t2: [x1 + u2[0] * d, y1 + u2[1] * d],
    u1,
    u2,
    angle,
  };
}

/**
 * `arcTo` as the canvas draws it: a line to the first tangent point, then the
 * arc to the second as one cubic. The control points sit `r·k` from the
 * tangent points toward the corner, `k = 4/3·tan(θ/4)` for the arc's sweep
 * `θ = π − angle`. Returns the new current point.
 */
function arcToCurves(
  target: PathTarget,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
): [number, number] {
  const t = arcToTangents(cx, cy, x1, y1, x2, y2, r);
  if (!t) {
    target.lineTo(x1, y1);
    return [x1, y1];
  }
  const k = (4 / 3) * Math.tan((Math.PI - t.angle) / 4);
  target.lineTo(t.t1[0], t.t1[1]);
  target.bezierCurveTo(
    t.t1[0] - t.u1[0] * r * k,
    t.t1[1] - t.u1[1] * r * k,
    t.t2[0] - t.u2[0] * r * k,
    t.t2[1] - t.u2[1] * r * k,
    t.t2[0],
    t.t2[1],
  );
  return t.t2;
}

function ellipsePoint(x: number, y: number, rx: number, ry: number, rotation: number, angle: number): [number, number] {
  const px = rx * Math.cos(angle);
  const py = ry * Math.sin(angle);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return [x + px * cos - py * sin, y + px * sin + py * cos];
}

/** The sweep an arc from `start` to `end` covers, as the canvas resolves it (signed, at most a full turn). */
function sweepOf(start: number, end: number, ccw: boolean): number {
  const TAU = Math.PI * 2;
  if (!ccw && end - start >= TAU) return TAU;
  if (ccw && start - end >= TAU) return -TAU;
  let sweep = end - start;
  if (!ccw) {
    sweep %= TAU;
    if (sweep < 0) sweep += TAU;
  } else {
    sweep %= TAU;
    if (sweep > 0) sweep -= TAU;
  }
  return sweep;
}

/**
 * `ellipse` as the canvas draws it: a line from the current point to the
 * arc's start (or a move there, opening a subpath), then the arc as cubics of at most a quarter turn each
 * (`k = 4/3·tan(φ/4)` for a piece of sweep `φ`).
 */
function ellipseCurves(
  target: PathTarget,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rotation: number,
  start: number,
  end: number,
  ccw: boolean,
  open: boolean,
): void {
  const sweep = sweepOf(start, end, ccw);
  const [x0, y0] = ellipsePoint(x, y, rx, ry, rotation, start);
  if (open) target.lineTo(x0, y0);
  else target.moveTo(x0, y0);
  if (sweep === 0) return;
  const pieces = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
  const step = sweep / pieces;
  const k = (4 / 3) * Math.tan(step / 4);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const rot = (px: number, py: number): [number, number] => [x + px * cos - py * sin, y + px * sin + py * cos];
  let a = start;
  for (let i = 0; i < pieces; i++) {
    const b = a + step;
    // Endpoints and tangents on the unrotated ellipse, then rotated into place.
    const p0x = rx * Math.cos(a);
    const p0y = ry * Math.sin(a);
    const p3x = rx * Math.cos(b);
    const p3y = ry * Math.sin(b);
    const c1 = rot(p0x - k * rx * Math.sin(a), p0y + k * ry * Math.cos(a));
    const c2 = rot(p3x + k * rx * Math.sin(b), p3y - k * ry * Math.cos(b));
    const end3 = rot(p3x, p3y);
    target.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], end3[0], end3[1]);
    a = b;
  }
}
