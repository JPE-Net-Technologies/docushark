/**
 * A canvas context that writes SVG (DSK-44). Diagrams exported as SVG are
 * drawn by the shapes' own handlers, as the screen and the PDF are, so an SVG
 * shows what the canvas shows: library shapes, icons, labels and all.
 *
 * It keeps the canvas's model and writes each paint as an element:
 *
 * - A path keeps its points where the canvas would put them (transformed as
 *   each is added). A fill or stroke writes them back in the user space of
 *   the transform at that moment, with that transform on the element, so the
 *   fill, the pen, its width and its dashes follow the canvas exactly. Arcs,
 *   `arcTo`, ellipses and rounded rectangles become cubics first.
 * - Colours become hex with an opacity, times `globalAlpha`. Gradients become
 *   SVG gradients in the same user space; a pattern becomes a `<pattern>` of
 *   its tile.
 * - `clip` opens a clipped group, closed by the `restore` that matches it.
 * - Text is a `<text>`, set on the alphabetic baseline the canvas would use,
 *   aligned with `text-anchor`, and narrowed to `maxWidth` as the canvas
 *   narrows it. Fonts are named, not embedded: a viewer without them uses its
 *   own, as with any SVG.
 * - An image whose source is a data URL is embedded as it is (an SVG icon
 *   stays vector); any other is drawn as a PNG, and so is an equation.
 * - Shadows and filters are skipped, as in the PDF.
 *
 * Measuring needs the browser: without a canvas (tests), text is measured at
 * an average width and the em box is assumed.
 */

import { RecordedPath, replayPath, withPathRecording, type PathTarget, type ReplayOptions } from '../../shapes/path/RecordedPath';
import { isEquationSource } from '../equationPicture';
import { parseColor } from '../patternUtils';

/** The largest canvas every browser draws on (iOS Safari's limits are the smallest). */
const MAX_SIDE = 8192;
const MAX_PIXELS = 16_000_000;

/** A transform, in the canvas's order: a b c d e f. */
type Matrix = [number, number, number, number, number, number];
type Point = [number, number];
type Segment = ['M', Point] | ['L', Point] | ['C', Point, Point, Point] | ['Q', Point, Point] | ['Z'];

interface Gradient {
  kind: 'linear' | 'radial';
  coords: number[];
  stops: Array<[number, string]>;
  addColorStop(offset: number, color: string): void;
}

interface Pattern {
  pattern: true;
  href: string;
  width: number;
  height: number;
  repetition: string;
}

type Paint = string | Gradient | Pattern;

interface State {
  transform: Matrix;
  fill: Paint;
  stroke: Paint;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  dash: number[];
  dashOffset: number;
  alpha: number;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  /** Clipped groups opened at this level, closed by its restore. */
  groups: number;
}

/** The context, plus what it drew. */
export type SvgCanvasContext = CanvasRenderingContext2D & {
  /** The drawing so far: `<defs>` content and the elements. Closes open groups. */
  svg(): { defs: string; body: string };
};

const SHIMS: ReplayOptions = { shimArcTo: true, shimEllipse: true, shimArc: true };

/**
 * Element ids are written with this mark and given their prefix at the end:
 * a hash of the drawing. The same drawing always gives the same SVG, and two
 * different drawings inlined in one web page never share an id (two identical
 * ones share identical definitions, which is harmless).
 */
const ID_MARK = '\u0001';

/** FNV-1a, 32 bits, as 8 hex digits. */
function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function apply(m: Matrix, x: number, y: number): Point {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return null;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

/** A number as SVG wants it: at most three decimals, no trailing zeros. */
function num(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const s = n.toFixed(3).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** A real canvas, for measuring and for drawing pictures; null without one (tests). */
function browserCanvas(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  try {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(1, 1).getContext('2d');
  } catch {
    // fall through
  }
  return null;
}

/** The parts of a CSS font the SVG names. */
function fontParts(css: string): { size: number; family: string; weight: string | null; style: string | null } {
  const match = /^\s*((?:(?:italic|oblique|normal|small-caps|bold|bolder|lighter|[1-9]00)\s+)*)(\d*\.?\d+)px(?:\s*\/\s*\S+)?\s+(.+?)\s*$/i.exec(css);
  if (!match) return { size: 10, family: 'sans-serif', weight: null, style: null };
  const words = (match[1] ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return {
    size: Number(match[2]),
    family: match[3]!,
    weight: words.find((w) => /^(bold|bolder|lighter|[1-9]00)$/.test(w)) ?? null,
    style: words.find((w) => w === 'italic' || w === 'oblique') ?? null,
  };
}

export function svgCanvasContext(): SvgCanvasContext {
  let ids = 0;
  const nextId = (kind: string) => `${ID_MARK}-${kind}${++ids}`;
  const defs: string[] = [];
  // Open groups: the root, then one per clip still open.
  const frames: Array<{ header: string; children: string[] }> = [{ header: '', children: [] }];
  const out = (element: string) => frames[frames.length - 1]!.children.push(element);
  const closeGroup = () => {
    const frame = frames.pop()!;
    out(`<g ${frame.header}>${frame.children.join('')}</g>`);
  };

  let state: State = {
    transform: [1, 0, 0, 1, 0, 0],
    fill: '#000000',
    stroke: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    dash: [],
    dashOffset: 0,
    alpha: 1,
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    groups: 0,
  };
  const saved: State[] = [];

  // The current path, in device space as the canvas keeps it.
  let path: Segment[] = [];
  let current: Point | null = null;
  let subpathStart: Point | null = null;
  // After a rect or roundRect: the next segment starts a subpath here.
  let pendingMove: Point | null = null;

  const toDevice = (x: number, y: number): Point => apply(state.transform, x, y);
  const ensureSubpath = (): boolean => {
    if (pendingMove) {
      path.push(['M', pendingMove]);
      pendingMove = null;
    }
    return current !== null;
  };

  const ops = {
    moveTo(x: number, y: number) {
      const p = toDevice(x, y);
      pendingMove = null;
      path.push(['M', p]);
      current = subpathStart = p;
    },
    lineTo(x: number, y: number) {
      if (!ensureSubpath()) return ops.moveTo(x, y);
      const p = toDevice(x, y);
      path.push(['L', p]);
      current = p;
    },
    bezierCurveTo(ax: number, ay: number, bx: number, by: number, x: number, y: number) {
      if (!ensureSubpath()) ops.moveTo(ax, ay);
      const p = toDevice(x, y);
      path.push(['C', toDevice(ax, ay), toDevice(bx, by), p]);
      current = p;
    },
    quadraticCurveTo(ax: number, ay: number, x: number, y: number) {
      if (!ensureSubpath()) ops.moveTo(ax, ay);
      const p = toDevice(x, y);
      path.push(['Q', toDevice(ax, ay), p]);
      current = p;
    },
    closePath() {
      if (!current) return;
      path.push(['Z']);
      current = subpathStart;
    },
    rect(x: number, y: number, w: number, h: number) {
      ops.moveTo(x, y);
      ops.lineTo(x + w, y);
      ops.lineTo(x + w, y + h);
      ops.lineTo(x, y + h);
      ops.closePath();
      // The canvas then starts a new subpath at the corner.
      pendingMove = current = subpathStart = toDevice(x, y);
    },
  };

  /** The context as a replay target. */
  const target: PathTarget = {
    moveTo: (x, y) => ops.moveTo(x, y),
    lineTo: (x, y) => ops.lineTo(x, y),
    closePath: () => ops.closePath(),
    quadraticCurveTo: (a, b, c, d) => ops.quadraticCurveTo(a, b, c, d),
    bezierCurveTo: (a, b, c, d, e, f) => ops.bezierCurveTo(a, b, c, d, e, f),
    arc: () => {
      throw new Error('svgCanvas: arcs are drawn as cubics');
    },
    rect: (x, y, w, h) => ops.rect(x, y, w, h),
  };

  /** Add to the current path as `build` builds it, arcs as cubics. */
  const drawPath = (build: (p: RecordedPath) => void): void => {
    const recorded = withPathRecording(() => new RecordedPath());
    // The current point, in the user space the call is made in.
    const inverse = invert(state.transform);
    const from = current && inverse ? apply(inverse, current[0], current[1]) : null;
    if (from) recorded.moveTo(from[0], from[1]);
    build(recorded);
    let carried = from !== null;
    replayPath(recorded, {
      ...target,
      moveTo: (x, y) => {
        if (carried) {
          carried = false;
          return;
        }
        ops.moveTo(x, y);
      },
    }, SHIMS);
  };

  /** A path's `d`, in the user space of `m`. */
  const dOf = (segments: Segment[], m: Matrix): string | null => {
    const inverse = invert(m);
    if (!inverse) return null;
    const pt = (p: Point) => {
      const [x, y] = apply(inverse, p[0], p[1]);
      return `${num(x)} ${num(y)}`;
    };
    return segments
      .map((s) => {
        switch (s[0]) {
          case 'M':
            return `M${pt(s[1])}`;
          case 'L':
            return `L${pt(s[1])}`;
          case 'C':
            return `C${pt(s[1])} ${pt(s[2])} ${pt(s[3])}`;
          case 'Q':
            return `Q${pt(s[1])} ${pt(s[2])}`;
          case 'Z':
            return 'Z';
        }
      })
      .join('');
  };

  const matrixAttr = (m: Matrix): string =>
    m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0
      ? ''
      : ` transform="matrix(${m.map(num).join(' ')})"`;

  let colourCanvas: ReturnType<typeof browserCanvas> | undefined;
  /** A colour as hex and an opacity, or as given where it isn't parsed. */
  const colourOf = (css: string): { color: string; alpha: number } => {
    const value = css.trim();
    if (value.toLowerCase() === 'transparent') return { color: '#000000', alpha: 0 };
    let parsed = parseColor(value);
    if (!parsed) {
      if (colourCanvas === undefined) colourCanvas = browserCanvas();
      if (colourCanvas) {
        colourCanvas.fillStyle = '#000000';
        colourCanvas.fillStyle = value;
        parsed = parseColor(String(colourCanvas.fillStyle));
      }
    }
    if (!parsed) return { color: value, alpha: 1 };
    const hex = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
    return { color: `#${hex(parsed.r)}${hex(parsed.g)}${hex(parsed.b)}`, alpha: parsed.a };
  };

  /**
   * Whether the canvas would take `value` as a paint. A colour it can't read
   * is ignored, and the paint before stays. Without a canvas to ask, any
   * string is taken.
   */
  const isPaint = (value: unknown): boolean => {
    if (typeof value !== 'string') return value !== null && value !== undefined;
    if (parseColor(value.trim()) || value.trim().toLowerCase() === 'transparent') return true;
    if (colourCanvas === undefined) colourCanvas = browserCanvas();
    if (!colourCanvas) return true;
    colourCanvas.fillStyle = '#010203';
    colourCanvas.fillStyle = value;
    return String(colourCanvas.fillStyle) !== '#010203';
  };

  /** The attributes that paint with `paint` as `kind` ('fill' or 'stroke'). */
  const paintAttrs = (kind: 'fill' | 'stroke', paint: Paint): string | null => {
    let ref: string;
    let alpha = state.alpha;
    if (typeof paint === 'string') {
      const { color, alpha: a } = colourOf(paint);
      if (a <= 0) return null;
      ref = color;
      alpha *= a;
    } else if ('pattern' in paint) {
      const id = nextId('p');
      const tile = `<image href="${escapeXml(paint.href)}" width="${num(paint.width)}" height="${num(paint.height)}"/>`;
      defs.push(`<pattern id="${id}" patternUnits="userSpaceOnUse" width="${num(paint.width)}" height="${num(paint.height)}">${tile}</pattern>`);
      ref = `url(#${id})`;
    } else {
      const id = nextId('g');
      const stops = paint.stops
        .map(([offset, stop]) => {
          const { color, alpha: a } = colourOf(stop);
          return `<stop offset="${num(offset)}" stop-color="${escapeXml(color)}"${a < 1 ? ` stop-opacity="${num(a)}"` : ''}/>`;
        })
        .join('');
      const c = paint.coords.map(num);
      defs.push(
        paint.kind === 'linear'
          ? `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${c[0]}" y1="${c[1]}" x2="${c[2]}" y2="${c[3]}">${stops}</linearGradient>`
          : `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" fx="${c[0]}" fy="${c[1]}" fr="${c[2]}" cx="${c[3]}" cy="${c[4]}" r="${c[5]}">${stops}</radialGradient>`,
      );
      ref = `url(#${id})`;
    }
    if (alpha <= 0) return null;
    return ` ${kind}="${escapeXml(ref)}"${alpha < 1 ? ` ${kind}-opacity="${num(alpha)}"` : ''}`;
  };

  const strokeAttrs = (): string => {
    let attrs = ` stroke-width="${num(state.lineWidth)}"`;
    if (state.lineCap !== 'butt') attrs += ` stroke-linecap="${state.lineCap}"`;
    if (state.lineJoin !== 'miter') attrs += ` stroke-linejoin="${state.lineJoin}"`;
    if (state.miterLimit !== 4) attrs += ` stroke-miterlimit="${num(state.miterLimit)}"`;
    if (state.dash.length > 0) {
      attrs += ` stroke-dasharray="${state.dash.map(num).join(' ')}"`;
      if (state.dashOffset) attrs += ` stroke-dashoffset="${num(state.dashOffset)}"`;
    }
    return attrs;
  };

  const paintPath = (kind: 'fill' | 'stroke', segments: Segment[], rule?: unknown): void => {
    if (segments.length === 0) return;
    const d = dOf(segments, state.transform);
    if (d === null) return;
    const paint = paintAttrs(kind, kind === 'fill' ? state.fill : state.stroke);
    if (paint === null) return;
    const shape = kind === 'fill' ? `${paint}${rule === 'evenodd' ? ' fill-rule="evenodd"' : ''}` : ` fill="none"${paint}${strokeAttrs()}`;
    out(`<path d="${d}"${shape}${matrixAttr(state.transform)}/>`);
  };

  const clipTo = (segments: Segment[], rule?: unknown): void => {
    const d = dOf(segments, state.transform) ?? '';
    const id = nextId('c');
    defs.push(
      `<clipPath id="${id}" clipPathUnits="userSpaceOnUse"><path d="${d}"${rule === 'evenodd' ? ' clip-rule="evenodd"' : ''}${matrixAttr(state.transform)}/></clipPath>`,
    );
    frames.push({ header: `clip-path="url(#${id})"`, children: [] });
    state.groups++;
  };

  /** Run `draw` with `path` as the current path, then put the current path back. */
  const withOwnPath = (recorded: unknown, draw: (segments: Segment[]) => void): void => {
    if (!(recorded instanceof RecordedPath) || !recorded.commands) {
      throw new Error('svgCanvas: a path that recorded nothing can\'t be drawn. Build it as a RecordedPath inside withPathRecording().');
    }
    const kept = { path, current, subpathStart, pendingMove };
    path = [];
    current = subpathStart = pendingMove = null;
    try {
      replayPath(recorded, target, SHIMS);
      draw(path);
    } finally {
      ({ path, current, subpathStart, pendingMove } = kept);
    }
  };

  let measureCanvas: ReturnType<typeof browserCanvas> | undefined;
  const measurer = () => {
    if (measureCanvas === undefined) measureCanvas = browserCanvas();
    if (measureCanvas) measureCanvas.font = state.font;
    return measureCanvas;
  };

  /** How far below `y` the alphabetic baseline is, for the current baseline. */
  const baselineShift = (text: string): number => {
    const baseline = state.textBaseline;
    if (baseline === 'alphabetic') return 0;
    const m = measurer();
    if (m) {
      // The canvas's own answer: the ink's top above each line differs by the shift.
      m.textBaseline = 'alphabetic';
      const above = m.measureText(text).actualBoundingBoxAscent;
      m.textBaseline = baseline;
      const shift = above - m.measureText(text).actualBoundingBoxAscent;
      m.textBaseline = 'alphabetic';
      if (Number.isFinite(shift)) return shift;
    }
    const size = fontParts(state.font).size;
    switch (baseline) {
      case 'top':
      case 'hanging':
        return 0.8 * size;
      case 'middle':
        return 0.3 * size;
      default:
        return -0.2 * size;
    }
  };

  const widthOf = (text: string): number => {
    const m = measurer();
    return m ? m.measureText(text).width : text.length * fontParts(state.font).size * 0.55;
  };

  const drawText = (kind: 'fill' | 'stroke', text: unknown, x: number, y: number, maxWidth?: number): void => {
    const str = String(text);
    if (str === '') return;
    const paint = paintAttrs(kind, kind === 'fill' ? state.fill : state.stroke);
    if (paint === null) return;
    const font = fontParts(state.font);
    const align = state.textAlign;
    const anchor = align === 'center' ? 'middle' : align === 'right' || align === 'end' ? 'end' : 'start';
    let attrs = ` x="${num(x)}" y="${num(y + baselineShift(str))}" font-family="${escapeXml(font.family)}" font-size="${num(font.size)}"`;
    if (font.weight) attrs += ` font-weight="${font.weight}"`;
    if (font.style) attrs += ` font-style="${font.style}"`;
    if (anchor !== 'start') attrs += ` text-anchor="${anchor}"`;
    if (maxWidth !== undefined && Number.isFinite(maxWidth) && maxWidth > 0 && widthOf(str) > maxWidth) {
      attrs += ` textLength="${num(maxWidth)}" lengthAdjust="spacingAndGlyphs"`;
    }
    const look = kind === 'fill' ? paint : ` fill="none"${paint}${strokeAttrs()}`;
    out(`<text${attrs}${look} xml:space="preserve"${matrixAttr(state.transform)}>${escapeXml(str)}</text>`);
  };

  /**
   * An image source as a URL the SVG can keep: a data URL as it is, anything
   * else as a PNG. An equation's picture is a PNG too: it's HTML inside an SVG,
   * which browsers show and drawing programs leave out.
   */
  const hrefOf = (source: unknown, width: number, height: number): string | null => {
    const src = (source as { src?: unknown }).src;
    if (typeof src === 'string' && src.startsWith('data:') && !isEquationSource(src)) return src;
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    // Past a browser's canvas limits it would draw nothing.
    const fit = Math.min(1, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
    canvas.width = Math.max(1, Math.ceil(width * fit));
    canvas.height = Math.max(1, Math.ceil(height * fit));
    const draw = canvas.getContext('2d');
    if (!draw) return null;
    draw.drawImage(source as CanvasImageSource, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  };

  const naturalSize = (source: unknown): [number, number] => {
    const s = source as { naturalWidth?: number; naturalHeight?: number; width?: unknown; height?: unknown };
    return [s.naturalWidth || (typeof s.width === 'number' ? s.width : 0), s.naturalHeight || (typeof s.height === 'number' ? s.height : 0)];
  };

  const drawImage = (source: unknown, ...n: number[]): void => {
    const [nw, nh] = naturalSize(source);
    let crop: number[] | null = null;
    let box: number[];
    if (n.length >= 8) {
      crop = n.slice(0, 4);
      box = n.slice(4, 8);
    } else if (n.length >= 4) box = n.slice(0, 4);
    else box = [n[0] ?? 0, n[1] ?? 0, nw, nh];
    const [dx, dy, dw, dh] = box as [number, number, number, number];
    if (!(dw > 0 && dh > 0) || state.alpha <= 0) return;
    const href = hrefOf(source, nw || dw, nh || dh);
    if (!href) return;
    const opacity = state.alpha < 1 ? ` opacity="${num(state.alpha)}"` : '';
    const image = (w: number, h: number) =>
      `<image href="${escapeXml(href)}" width="${num(w)}" height="${num(h)}" preserveAspectRatio="none"/>`;
    const inner = crop
      ? `<svg x="${num(dx)}" y="${num(dy)}" width="${num(dw)}" height="${num(dh)}" viewBox="${crop.map(num).join(' ')}" preserveAspectRatio="none">${image(nw || crop[2]!, nh || crop[3]!)}</svg>`
      : `<svg x="${num(dx)}" y="${num(dy)}" width="${num(dw)}" height="${num(dh)}" viewBox="0 0 ${num(nw || dw)} ${num(nh || dh)}" preserveAspectRatio="none">${image(nw || dw, nh || dh)}</svg>`;
    out(`<g${opacity}${matrixAttr(state.transform)}>${inner}</g>`);
  };

  const gradient = (kind: 'linear' | 'radial', coords: number[]): Gradient => ({
    kind,
    coords,
    stops: [],
    addColorStop(offset: number, color: string) {
      this.stops.push([offset, color]);
    },
  });

  const context = {
    get canvas() {
      return null;
    },
    // Transform
    save() {
      // The outer level keeps its own count of clipped groups; the new level starts with none.
      saved.push({ ...state, transform: [...state.transform] as Matrix, dash: [...state.dash] });
      state = { ...state, transform: [...state.transform] as Matrix, dash: [...state.dash], groups: 0 };
    },
    restore() {
      const previous = saved.pop();
      if (!previous) return;
      for (let i = 0; i < state.groups; i++) closeGroup();
      state = previous;
    },
    translate(x: number, y: number) {
      state.transform = multiply(state.transform, [1, 0, 0, 1, x, y]);
    },
    scale(x: number, y: number) {
      state.transform = multiply(state.transform, [x, 0, 0, y, 0, 0]);
    },
    rotate(angle: number) {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      state.transform = multiply(state.transform, [c, s, -s, c, 0, 0]);
    },
    transform(a: number, b: number, c: number, d: number, e: number, f: number) {
      state.transform = multiply(state.transform, [a, b, c, d, e, f]);
    },
    setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
      state.transform =
        typeof a === 'object'
          ? [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0]
          : [a, b, c, d, e, f];
    },
    resetTransform() {
      state.transform = [1, 0, 0, 1, 0, 0];
    },
    getTransform() {
      const [a, b, c, d, e, f] = state.transform;
      return { a, b, c, d, e, f, is2D: true, isIdentity: a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0 };
    },
    // Paths
    beginPath() {
      path = [];
      current = subpathStart = pendingMove = null;
    },
    moveTo: ops.moveTo,
    lineTo: ops.lineTo,
    bezierCurveTo: ops.bezierCurveTo,
    quadraticCurveTo: ops.quadraticCurveTo,
    closePath: ops.closePath,
    rect: ops.rect,
    arc(x: number, y: number, r: number, s: number, e: number, ccw?: boolean) {
      drawPath((p) => p.arc(x, y, r, s, e, ccw));
    },
    arcTo(x1: number, y1: number, x2: number, y2: number, r: number) {
      drawPath((p) => p.arcTo(x1, y1, x2, y2, r));
    },
    ellipse(x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number, ccw?: boolean) {
      drawPath((p) => p.ellipse(x, y, rx, ry, rot, s, e, ccw));
    },
    roundRect(x: number, y: number, w: number, h: number, radii?: number | number[]) {
      const list = (Array.isArray(radii) ? radii : [radii ?? 0]).map((r) => Math.max(0, Number(r) || 0));
      const [a = 0, b = a, c = a, d = b] = list;
      const [tl, tr, br, bl] = list.length === 3 ? [a, b, c, b] : [a, b, c, d];
      const k = Math.min(1, Math.abs(w) / (tl + tr || 1), Math.abs(w) / (bl + br || 1), Math.abs(h) / (tl + bl || 1), Math.abs(h) / (tr + br || 1));
      drawPath((p) => {
        p.moveTo(x + tl * k, y);
        p.arcTo(x + w, y, x + w, y + h, tr * k);
        p.arcTo(x + w, y + h, x, y + h, br * k);
        p.arcTo(x, y + h, x, y, bl * k);
        p.arcTo(x, y, x + w, y, tl * k);
        p.closePath();
      });
      pendingMove = current = subpathStart = toDevice(x, y);
    },
    fill(first?: unknown, second?: unknown) {
      if (typeof first === 'object' && first !== null) withOwnPath(first, (segments) => paintPath('fill', segments, second));
      else paintPath('fill', path, first);
    },
    stroke(first?: unknown) {
      if (typeof first === 'object' && first !== null) withOwnPath(first, (segments) => paintPath('stroke', segments));
      else paintPath('stroke', path);
    },
    clip(first?: unknown, second?: unknown) {
      if (typeof first === 'object' && first !== null) withOwnPath(first, (segments) => clipTo(segments, second));
      else clipTo(path, first);
    },
    fillRect(x: number, y: number, w: number, h: number) {
      const kept = { path, current, subpathStart, pendingMove };
      path = [];
      current = subpathStart = pendingMove = null;
      ops.rect(x, y, w, h);
      paintPath('fill', path);
      ({ path, current, subpathStart, pendingMove } = kept);
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      const kept = { path, current, subpathStart, pendingMove };
      path = [];
      current = subpathStart = pendingMove = null;
      ops.rect(x, y, w, h);
      paintPath('stroke', path);
      ({ path, current, subpathStart, pendingMove } = kept);
    },
    clearRect() {
      // An SVG can't erase; the export draws on a fresh surface anyway.
    },
    isPointInPath() {
      return false;
    },
    isPointInStroke() {
      return false;
    },
    // Text
    fillText(text: unknown, x: number, y: number, maxWidth?: number) {
      drawText('fill', text, x, y, maxWidth);
    },
    strokeText(text: unknown, x: number, y: number, maxWidth?: number) {
      drawText('stroke', text, x, y, maxWidth);
    },
    measureText(text: unknown) {
      const str = String(text);
      const m = measurer();
      if (m) return m.measureText(str);
      const size = fontParts(state.font).size;
      const width = widthOf(str);
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0.8 * size,
        actualBoundingBoxDescent: 0.2 * size,
        fontBoundingBoxAscent: 0.8 * size,
        fontBoundingBoxDescent: 0.2 * size,
        emHeightAscent: 0.8 * size,
        emHeightDescent: 0.2 * size,
        hangingBaseline: 0.8 * size,
        alphabeticBaseline: 0,
        ideographicBaseline: -0.2 * size,
      } as TextMetrics;
    },
    // Images and paint
    drawImage,
    createLinearGradient(x0: number, y0: number, x1: number, y1: number) {
      return gradient('linear', [x0, y0, x1, y1]);
    },
    createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
      return gradient('radial', [x0, y0, r0, x1, y1, r1]);
    },
    createPattern(image: unknown, repetition: string | null): Pattern | null {
      const [w, h] = naturalSize(image);
      if (!(w > 0 && h > 0)) return null;
      const href = hrefOf(image, w, h);
      return href ? { pattern: true, href, width: w, height: h, repetition: repetition ?? 'repeat' } : null;
    },
    setLineDash(segments: number[]) {
      if (!segments.every((d) => Number.isFinite(d) && d >= 0)) return;
      state.dash = segments.length % 2 ? [...segments, ...segments] : [...segments];
    },
    getLineDash() {
      return [...state.dash];
    },
    svg() {
      while (frames.length > 1) closeGroup();
      const drawing = { defs: defs.join(''), body: frames[0]!.children.join('\n') };
      const prefix = `dsk${hashOf(drawing.defs + drawing.body)}`;
      return { defs: drawing.defs.split(ID_MARK).join(prefix), body: drawing.body.split(ID_MARK).join(prefix) };
    },
  };

  // Properties: the canvas's state, as the handlers set and read it.
  const props: Record<string, { get: () => unknown; set: (value: unknown) => void }> = {
    fillStyle: {
      get: () => state.fill,
      set: (v) => {
        if (isPaint(v)) state.fill = v as Paint;
      },
    },
    strokeStyle: {
      get: () => state.stroke,
      set: (v) => {
        if (isPaint(v)) state.stroke = v as Paint;
      },
    },
    lineWidth: {
      get: () => state.lineWidth,
      set: (v) => {
        if (Number(v) > 0) state.lineWidth = Number(v);
      },
    },
    lineCap: { get: () => state.lineCap, set: (v) => (state.lineCap = v as CanvasLineCap) },
    lineJoin: { get: () => state.lineJoin, set: (v) => (state.lineJoin = v as CanvasLineJoin) },
    miterLimit: {
      get: () => state.miterLimit,
      set: (v) => {
        if (Number(v) > 0) state.miterLimit = Number(v);
      },
    },
    lineDashOffset: {
      get: () => state.dashOffset,
      set: (v) => {
        if (Number.isFinite(Number(v))) state.dashOffset = Number(v);
      },
    },
    globalAlpha: {
      get: () => state.alpha,
      set: (v) => {
        const a = Number(v);
        if (Number.isFinite(a) && a >= 0 && a <= 1) state.alpha = a;
      },
    },
    font: { get: () => state.font, set: (v) => (state.font = String(v)) },
    textAlign: { get: () => state.textAlign, set: (v) => (state.textAlign = v as CanvasTextAlign) },
    textBaseline: { get: () => state.textBaseline, set: (v) => (state.textBaseline = v as CanvasTextBaseline) },
  };
  for (const [name, prop] of Object.entries(props)) {
    Object.defineProperty(context, name, { get: prop.get, set: prop.set, enumerable: true });
  }
  // Skipped, as in the PDF: shadows, filters and compositing.
  for (const name of ['shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'filter', 'globalCompositeOperation', 'imageSmoothingEnabled', 'imageSmoothingQuality', 'direction', 'letterSpacing', 'fontKerning']) {
    let value: unknown;
    Object.defineProperty(context, name, { get: () => value, set: (v) => (value = v), enumerable: true });
  }

  return context as unknown as SvgCanvasContext;
}
