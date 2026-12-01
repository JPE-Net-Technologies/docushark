/**
 * jsPDF's `context2d` as a canvas the shape handlers can draw on (DSK-44).
 *
 * Diagrams go into the PDF as vectors drawn by the shapes' own handlers, so
 * they show what the canvas shows, their text stays text, and they stay
 * sharp at any zoom. jsPDF's `context2d` covers most of the canvas API; this
 * fills the gaps the handlers meet (DSK-243 spike):
 *
 * - `fill`, `stroke` and `clip` with a path: shapes build `RecordedPath`s
 *   (inside `withPathRecording`), which are replayed onto the context.
 * - `arcTo`, `ellipse` and `roundRect`: drawn as lines and cubics, from the
 *   current point this tracks.
 * - `globalAlpha`: jsPDF draws everything opaque, so painting goes through
 *   jsPDF's own opacity state (`setGState`).
 * - Shadows are skipped, and a pattern fill keeps the colour under it.
 * - A label with characters the PDF font can't draw (CJK, emoji, Arabic) is
 *   drawn as a picture of that label, made by the browser, in its exact box.
 *   Everything else stays text. Without a real canvas (tests), it stays text.
 *
 * Path calls go through to the context as they come, so a transform applies
 * to each point exactly when the canvas would apply it.
 */

import type { jsPDF } from 'jspdf';
import { RecordedPath, replayPath, withPathRecording, type PathTarget } from '../../shapes/path/RecordedPath';
import { isIgnorable } from './fallbackFonts';

/** What jsPDF's `context2d` offers, as far as this uses it. */
type Context2d = CanvasRenderingContext2D & Record<string, unknown>;

interface GStateDoc {
  GState: new (options: Record<string, number>) => unknown;
  setGState(state: unknown): unknown;
}

/** A pattern fill stand-in: the colour under it stays. */
const PATTERN = { pattern: true } as const;

/**
 * `doc.context2d`, wrapped. Use it only inside `withPathRecording`, so the
 * paths shapes build can be replayed.
 */
export function pdfCanvasContext(doc: jsPDF): CanvasRenderingContext2D {
  const ctx2d = (doc as unknown as { context2d: Context2d }).context2d;
  const gstate = doc as unknown as GStateDoc;

  // The current point and subpath start, in the coordinates the calls give.
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let open = false;
  let alpha = 1;
  const alphaStack: number[] = [];
  // The CSS font and fill the handlers set, for a label drawn as a picture.
  let cssFont = '10px sans-serif';
  let fillCss: unknown = '#000000';

  /** Whether the PDF's current font has every character of `text`. */
  const fontHas = (text: string): boolean => {
    const font = doc.getFont() as unknown as { metadata?: { cmap?: { unicode?: { codeMap?: Record<number, number> } | null } } };
    const map = font.metadata?.cmap?.unicode?.codeMap;
    if (!map) return true;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x0370 || isIgnorable(cp)) continue;
      if (!map[cp]) return false;
    }
    return true;
  };

  /**
   * Draw `text` as a picture the browser makes, in the box the text would
   * fill. False where there's no real canvas to make it with.
   */
  const pictureText = (text: string, x: number, y: number): boolean => {
    if (typeof OffscreenCanvas === 'undefined' || typeof document === 'undefined') return false;
    const canvas = document.createElement('canvas');
    const measure = canvas.getContext('2d');
    if (!measure) return false;
    measure.font = cssFont;
    const m = measure.measureText(text);
    const ascent = m.fontBoundingBoxAscent || m.actualBoundingBoxAscent;
    const descent = m.fontBoundingBoxDescent || m.actualBoundingBoxDescent;
    const width = m.width;
    if (!(width > 0) || !(ascent + descent > 0)) return false;
    const align = String(ctx2d.textAlign ?? 'start');
    const baseline = String(ctx2d.textBaseline ?? 'alphabetic');
    const left = align === 'center' ? x - width / 2 : align === 'right' || align === 'end' ? x - width : x;
    const base =
      baseline === 'top' || baseline === 'hanging'
        ? y + ascent
        : baseline === 'middle'
          ? y + (ascent - descent) / 2
          : baseline === 'bottom' || baseline === 'ideographic'
            ? y - descent
            : y;
    // Four device pixels to the unit keeps it sharp at print sizes.
    const scale = 4;
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil((ascent + descent) * scale);
    const draw = canvas.getContext('2d')!;
    draw.scale(scale, scale);
    draw.font = cssFont;
    draw.fillStyle = typeof fillCss === 'string' ? fillCss : '#000000';
    draw.textAlign = 'left';
    draw.textBaseline = 'alphabetic';
    draw.fillText(text, 0, ascent);
    painted(() => ctx2d.drawImage(canvas, left, base - ascent, width, ascent + descent));
    return true;
  };

  /** The context as a replay target: path calls straight to jsPDF. */
  const target: PathTarget = {
    moveTo: (x, y) => ctx2d.moveTo(x, y),
    lineTo: (x, y) => ctx2d.lineTo(x, y),
    closePath: () => ctx2d.closePath(),
    quadraticCurveTo: (a, b, c, d) => ctx2d.quadraticCurveTo(a, b, c, d),
    bezierCurveTo: (a, b, c, d, e, f) => ctx2d.bezierCurveTo(a, b, c, d, e, f),
    arc: (x, y, r, s, e, ccw) => ctx2d.arc(x, y, r, s, e, ccw),
    rect: (x, y, w, h) => ctx2d.rect(x, y, w, h),
  };

  /** Draw one recorded path onto the context, shimming what jsPDF lacks. */
  const drawPath = (build: (p: RecordedPath) => void): void => {
    const path = withPathRecording(() => new RecordedPath());
    if (open) path.moveTo(cx, cy);
    build(path);
    // The leading moveTo only carried the current point into the replay: the
    // context has it already. Replay it onto a target that drops it.
    let carried = open;
    const onward: PathTarget = {
      ...target,
      moveTo: (x, y) => {
        if (carried) {
          carried = false;
          return;
        }
        target.moveTo(x, y);
      },
    };
    [cx, cy] = replayPath(path, onward, { shimArcTo: true, shimEllipse: true });
    open = true;
  };

  /** Paint with `paint`, through jsPDF's opacity state when `alpha` < 1. */
  const painted = (paint: () => unknown): unknown => {
    if (alpha >= 1) return paint();
    gstate.setGState(new gstate.GState({ opacity: alpha, 'stroke-opacity': alpha }));
    try {
      return paint();
    } finally {
      gstate.setGState(new gstate.GState({ opacity: 1, 'stroke-opacity': 1 }));
    }
  };

  const withPath = (method: 'fill' | 'stroke' | 'clip') =>
    (...args: unknown[]): unknown => {
      const [first, ...rest] = args;
      if (first instanceof RecordedPath) {
        if (!first.commands) {
          // Built outside withPathRecording: nothing to replay.
          return undefined;
        }
        ctx2d.beginPath();
        replayPath(first, target, { shimArcTo: true, shimEllipse: true });
        const call = () => (ctx2d[method] as (...a: unknown[]) => unknown).apply(ctx2d, rest);
        return method === 'clip' ? call() : painted(call);
      }
      const call = () => (ctx2d[method] as (...a: unknown[]) => unknown).apply(ctx2d, args);
      return method === 'clip' ? call() : painted(call);
    };

  const overrides: Record<string, unknown> = {
    beginPath: () => {
      open = false;
      return ctx2d.beginPath();
    },
    moveTo: (x: number, y: number) => {
      [cx, cy, sx, sy] = [x, y, x, y];
      open = true;
      return ctx2d.moveTo(x, y);
    },
    lineTo: (x: number, y: number) => {
      [cx, cy] = [x, y];
      open = true;
      return ctx2d.lineTo(x, y);
    },
    closePath: () => {
      [cx, cy] = [sx, sy];
      return ctx2d.closePath();
    },
    quadraticCurveTo: (a: number, b: number, x: number, y: number) => {
      [cx, cy] = [x, y];
      open = true;
      return ctx2d.quadraticCurveTo(a, b, x, y);
    },
    bezierCurveTo: (a: number, b: number, c: number, d: number, x: number, y: number) => {
      [cx, cy] = [x, y];
      open = true;
      return ctx2d.bezierCurveTo(a, b, c, d, x, y);
    },
    arc: (x: number, y: number, r: number, s: number, e: number, ccw?: boolean) => {
      [cx, cy] = [x + r * Math.cos(e), y + r * Math.sin(e)];
      open = true;
      return ctx2d.arc(x, y, r, s, e, ccw);
    },
    rect: (x: number, y: number, w: number, h: number) => {
      [cx, cy, sx, sy] = [x, y, x, y];
      open = true;
      return ctx2d.rect(x, y, w, h);
    },
    arcTo: (x1: number, y1: number, x2: number, y2: number, r: number) => drawPath((p) => p.arcTo(x1, y1, x2, y2, r)),
    ellipse: (x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number, ccw?: boolean) =>
      drawPath((p) => p.ellipse(x, y, rx, ry, rot, s, e, ccw)),
    roundRect: (x: number, y: number, w: number, h: number, radii?: number | number[]) => {
      const r = Math.max(0, Math.min(Array.isArray(radii) ? (radii[0] ?? 0) : (radii ?? 0), Math.abs(w) / 2, Math.abs(h) / 2));
      open = false;
      drawPath((p) => {
        p.moveTo(x + r, y);
        p.arcTo(x + w, y, x + w, y + h, r);
        p.arcTo(x + w, y + h, x, y + h, r);
        p.arcTo(x, y + h, x, y, r);
        p.arcTo(x, y, x + w, y, r);
        p.closePath();
      });
      [cx, cy] = [x, y];
    },
    fill: withPath('fill'),
    stroke: withPath('stroke'),
    clip: withPath('clip'),
    fillRect: (...args: number[]) => painted(() => (ctx2d.fillRect as (...a: number[]) => void)(...args)),
    strokeRect: (...args: number[]) => painted(() => (ctx2d.strokeRect as (...a: number[]) => void)(...args)),
    fillText: (...args: unknown[]) => {
      const [text, x, y] = args as [string, number, number];
      if (!fontHas(String(text)) && pictureText(String(text), x, y)) return undefined;
      return painted(() => (ctx2d.fillText as (...a: unknown[]) => void).apply(ctx2d, args));
    },
    strokeText: (...args: unknown[]) => painted(() => (ctx2d.strokeText as (...a: unknown[]) => void).apply(ctx2d, args)),
    drawImage: (...args: unknown[]) => painted(() => (ctx2d.drawImage as (...a: unknown[]) => void).apply(ctx2d, args)),
    save: () => {
      alphaStack.push(alpha);
      return ctx2d.save();
    },
    restore: () => {
      alpha = alphaStack.pop() ?? 1;
      return ctx2d.restore();
    },
    createPattern: () => PATTERN,
  };

  const ignored = new Set(['shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'filter']);

  return new Proxy(ctx2d, {
    get(target_, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop];
      if (prop === 'globalAlpha') return alpha;
      const value = Reflect.get(target_, prop, receiver);
      return typeof value === 'function' ? value.bind(target_) : value;
    },
    set(target_, prop, value, receiver) {
      if (prop === 'globalAlpha') {
        alpha = Math.max(0, Math.min(1, Number(value)));
        return true;
      }
      if (typeof prop === 'string' && ignored.has(prop)) return true;
      if (prop === 'font') cssFont = String(value);
      if (prop === 'fillStyle' && value !== PATTERN) fillCss = value;
      if ((prop === 'fillStyle' || prop === 'strokeStyle') && value === PATTERN) return true;
      return Reflect.set(target_, prop, value, receiver);
    },
  }) as unknown as CanvasRenderingContext2D;
}
