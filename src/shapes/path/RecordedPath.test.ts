import { describe, it, expect, vi, afterEach } from 'vitest';
import { RecordedPath, replayPath, withPathRecording, type PathTarget } from './RecordedPath';
import * as rectangle from '../Rectangle';
import * as ellipse from '../Ellipse';
import * as flowchart from '../library/flowchartShapes';
import * as activity from '../library/activityDiagramShapes';
import * as sequence from '../library/sequenceDiagramShapes';
import * as umlClass from '../library/umlClassShapes';
import * as umlUseCase from '../library/umlUseCaseShapes';
import * as erd from '../library/erdShapes';

type Call = [string, ...unknown[]];

/** A replay target that records what it's asked to draw. */
class Target implements PathTarget {
  readonly calls: Call[] = [];
  moveTo(...a: number[]): void {
    this.calls.push(['moveTo', ...a]);
  }
  lineTo(...a: number[]): void {
    this.calls.push(['lineTo', ...a]);
  }
  closePath(): void {
    this.calls.push(['closePath']);
  }
  quadraticCurveTo(...a: number[]): void {
    this.calls.push(['quadraticCurveTo', ...a]);
  }
  bezierCurveTo(...a: number[]): void {
    this.calls.push(['bezierCurveTo', ...a]);
  }
  arc(...a: unknown[]): void {
    this.calls.push(['arc', ...a]);
  }
  rect(...a: number[]): void {
    this.calls.push(['rect', ...a]);
  }
}

/** A target that also has `arcTo` and `ellipse`, as a real canvas does. */
class FullTarget extends Target {
  arcTo(...a: number[]): void {
    this.calls.push(['arcTo', ...a]);
  }
  ellipse(...a: unknown[]): void {
    this.calls.push(['ellipse', ...a]);
  }
}

/** The point at `t` on the cubic from `p0` through `c1`, `c2` to `p3`. */
function cubicAt(p0: number[], c: number[], t: number): [number, number] {
  const [c1x, c1y, c2x, c2y, p3x, p3y] = c as [number, number, number, number, number, number];
  const u = 1 - t;
  const x = u * u * u * p0[0]! + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * p3x;
  const y = u * u * u * p0[1]! + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * p3y;
  return [x, y];
}

afterEach(() => vi.restoreAllMocks());

describe('RecordedPath (DSK-44)', () => {
  it('is a Path2D, so the screen draws and hit-tests it natively', () => {
    expect(new RecordedPath()).toBeInstanceOf(Path2D);
  });

  it('records each command in order, and builds the native path too', () => {
    const lineTo = vi.spyOn(Path2D.prototype, 'lineTo');
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(1, 2);
    path.lineTo(3, 4);
    path.arc(0, 0, 5, 0, 1);
    path.ellipse(0, 0, 2, 1, 0, 0, Math.PI, true);
    path.rect(0, 0, 1, 1);
    path.closePath();
    expect(path.commands).toEqual([
      ['moveTo', 1, 2],
      ['lineTo', 3, 4],
      ['arc', 0, 0, 5, 0, 1, false],
      ['ellipse', 0, 0, 2, 1, 0, 0, Math.PI, true],
      ['rect', 0, 0, 1, 1],
      ['closePath'],
    ]);
    expect(lineTo).toHaveBeenCalledWith(3, 4);
  });

  it('replays onto a target that has every method exactly as it was built', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(0, 0);
    path.quadraticCurveTo(1, 1, 2, 0);
    path.bezierCurveTo(3, 1, 4, 1, 5, 0);
    path.arcTo(6, 0, 6, 1, 0.5);
    path.ellipse(8, 8, 2, 1, 0.3, 0, Math.PI, false);
    path.closePath();
    const target = new FullTarget();
    replayPath(path, target);
    expect(target.calls).toEqual(path.commands!.map((c) => [...c]));
  });
});

describe('recording only where it is asked for', () => {
  it('records nothing outside withPathRecording, so the screen pays nothing for it', () => {
    const path = new RecordedPath();
    path.moveTo(0, 0);
    path.lineTo(1, 1);
    expect(path.commands).toBeNull();
  });

  it('refuses to replay a path that recorded nothing, rather than drawing a blank', () => {
    const path = new RecordedPath();
    path.moveTo(0, 0);
    expect(() => replayPath(path, new Target())).toThrow(/withPathRecording/);
  });

  it('records inside it, nested too, and stops after it', () => {
    const inner = withPathRecording(() => withPathRecording(() => new RecordedPath()));
    const after = new RecordedPath();
    expect(inner.commands).toEqual([]);
    expect(after.commands).toBeNull();
  });

  it('stops recording when the drawing throws', () => {
    expect(() => withPathRecording(() => { throw new Error('boom'); })).toThrow('boom');
    expect(new RecordedPath().commands).toBeNull();
  });
});

describe('the arcTo shim', () => {
  it('draws a right-angle rounded corner on the true circle', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(0, 0);
    path.arcTo(10, 0, 10, 10, 4);
    const target = new Target();
    replayPath(path, target, { shimArcTo: true });
    const [op, tx, ty] = target.calls[1]!;
    expect(op).toBe('lineTo');
    expect(tx).toBeCloseTo(6, 9);
    expect(ty).toBeCloseTo(0, 9);
    const [, ...curve] = target.calls[2]!;
    expect(curve[4]).toBeCloseTo(10, 9);
    expect(curve[5]).toBeCloseTo(4, 9);
    for (const t of [0.25, 0.5, 0.75]) {
      const [x, y] = cubicAt([6, 0], curve as number[], t);
      expect(Math.hypot(x - 6, y - 4)).toBeCloseTo(4, 2);
    }
  });

  it('draws a 60° corner on the true circle too', () => {
    // Corner at the origin; in from +x, out toward 60°. r = 2.
    const r = 2;
    const u2 = [Math.cos(Math.PI / 3), Math.sin(Math.PI / 3)];
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(10, 0);
    path.arcTo(0, 0, 10 * u2[0]!, 10 * u2[1]!, r);
    const target = new Target();
    replayPath(path, target, { shimArcTo: true });
    // The circle's centre is on the bisector, r / sin(30°) from the corner.
    const bis = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)];
    const centre = [bis[0]! * 2 * r, bis[1]! * 2 * r];
    const start = (target.calls[1]!.slice(1) as number[]);
    const curve = target.calls[2]!.slice(1) as number[];
    for (const t of [0.25, 0.5, 0.75]) {
      const [x, y] = cubicAt(start, curve, t);
      const error = Math.abs(Math.hypot(x - centre[0]!, y - centre[1]!) - r) / r;
      expect(error).toBeLessThan(0.003);
    }
  });

  it('starts a subpath at the corner when there is none', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.arcTo(5, 5, 10, 5, 1);
    const target = new Target();
    replayPath(path, target, { shimArcTo: true });
    expect(target.calls[0]).toEqual(['moveTo', 5, 5]);
  });

  it('draws a straight line to the corner when the points are in a line', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(0, 0);
    path.arcTo(5, 0, 10, 0, 2);
    const target = new Target();
    replayPath(path, target, { shimArcTo: true });
    expect(target.calls).toEqual([
      ['moveTo', 0, 0],
      ['lineTo', 5, 0],
    ]);
  });
});

describe('the ellipse shim', () => {
  /** How far a point is from the ellipse, as a fraction (0 on it). */
  function offEllipse([x, y]: number[], cx: number, cy: number, rx: number, ry: number, rotation: number): number {
    const dx = x! - cx;
    const dy = y! - cy;
    const lx = dx * Math.cos(-rotation) - dy * Math.sin(-rotation);
    const ly = dx * Math.sin(-rotation) + dy * Math.cos(-rotation);
    return Math.abs(Math.hypot(lx / rx, ly / ry) - 1);
  }

  function check(rotation: number): void {
    const path = withPathRecording(() => new RecordedPath());
    path.ellipse(50, 30, 40, 20, rotation, 0, Math.PI * 2);
    const target = new Target();
    replayPath(path, target, { shimEllipse: true });
    // No subpath before it: it opens one, then four quarter curves.
    expect(target.calls[0]![0]).toBe('moveTo');
    expect(target.calls.slice(1).map((c) => c[0])).toEqual(Array(4).fill('bezierCurveTo'));
    let from = target.calls[0]!.slice(1) as number[];
    for (const call of target.calls.slice(1)) {
      const curve = call.slice(1) as number[];
      for (const t of [0.25, 0.5, 0.75]) expect(offEllipse(cubicAt(from, curve, t), 50, 30, 40, 20, rotation)).toBeLessThan(0.002);
      from = curve.slice(4);
    }
  }

  it('draws a whole ellipse as four curves on the true ellipse', () => check(0));
  it('and a rotated one', () => check(0.7));

  it('continues an open subpath with a line to where the arc starts', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(0, 0);
    path.ellipse(10, 0, 5, 5, 0, 0, Math.PI);
    const target = new Target();
    replayPath(path, target, { shimEllipse: true });
    expect(target.calls[1]).toEqual(['lineTo', 15, 0]);
    expect(target.calls.slice(2).map((c) => c[0])).toEqual(['bezierCurveTo', 'bezierCurveTo']);
  });
});

describe('the arc shim', () => {
  function onCircle(points: number[][], curves: number[][], cx: number, cy: number, r: number): void {
    let from = points[0]!;
    for (const curve of curves) {
      for (const t of [0.25, 0.5, 0.75]) {
        const [x, y] = cubicAt(from, curve, t);
        expect(Math.abs(Math.hypot(x - cx, y - cy) - r) / r).toBeLessThan(0.002);
      }
      from = curve.slice(4);
    }
  }

  it('draws a quarter arc as one curve on the true circle, from its start', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.arc(20, 20, 10, 0, Math.PI / 2);
    const target = new Target();
    replayPath(path, target, { shimArc: true });
    expect(target.calls.map((c) => c[0])).toEqual(['moveTo', 'bezierCurveTo']);
    expect(target.calls[0]).toEqual(['moveTo', 30, 20]);
    onCircle([[30, 20]], [target.calls[1]!.slice(1) as number[]], 20, 20, 10);
  });

  it('draws counterclockwise the long way round, as the canvas does', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.arc(0, 0, 10, 0, Math.PI / 2, true);
    const target = new Target();
    replayPath(path, target, { shimArc: true });
    // Three quarters: three curves, through the top of the circle (y < 0).
    const curves = target.calls.slice(1).map((c) => c.slice(1) as number[]);
    expect(curves).toHaveLength(3);
    onCircle([[10, 0]], curves, 0, 0, 10);
    expect(curves[0]![5]).toBeLessThan(0);
  });

  it('continues an open subpath with a line to where the arc starts', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.moveTo(0, 0);
    path.arc(10, 0, 5, Math.PI, 0);
    const target = new Target();
    replayPath(path, target, { shimArc: true });
    expect(target.calls[1]).toEqual(['lineTo', 5, expect.closeTo(0, 9)]);
  });

  it('leaves arcs to the target without it', () => {
    const path = withPathRecording(() => new RecordedPath());
    path.arc(0, 0, 10, 0, Math.PI);
    const target = new Target();
    replayPath(path, target);
    expect(target.calls).toEqual([['arc', 0, 0, 10, 0, Math.PI, false]]);
  });
});

describe('every shape builds a RecordedPath with geometry (DSK-44)', () => {
  const modules = { rectangle, ellipse, flowchart, activity, sequence, umlClass, umlUseCase, erd };
  const definitions = Object.entries(modules).flatMap(([module, exports]) =>
    Object.entries(exports as Record<string, unknown>)
      .filter(
        (entry): entry is [string, { pathBuilder: (w: number, h: number) => unknown }] =>
          typeof entry[1] === 'object' &&
          entry[1] !== null &&
          typeof (entry[1] as { pathBuilder?: unknown }).pathBuilder === 'function',
      )
      .map(([name, def]) => [`${module}.${name}`, def] as const),
  );

  it('finds the shapes', () => {
    expect(definitions.length).toBeGreaterThan(40);
  });

  it.each(definitions)('%s', (_name, def) => {
    const path = withPathRecording(() => def.pathBuilder(120, 80));
    expect(path).toBeInstanceOf(RecordedPath);
    expect((path as RecordedPath).commands?.length).toBeGreaterThan(0);
  });
});
