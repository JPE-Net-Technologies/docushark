/**
 * jsPDF's `context2d` as a canvas the shape handlers can draw on (DSK-44).
 *
 * Diagrams go into the PDF as vectors drawn by the shapes' own handlers, so
 * they show what the canvas shows, their text stays text, and they stay
 * sharp at any zoom. jsPDF's `context2d` turns canvas calls into PDF
 * operators. This wraps it wherever it draws differently from a canvas:
 *
 * - Paths: `fill`, `stroke` and `clip` with a path replay the shape's
 *   `RecordedPath` (built inside `withPathRecording`), leaving the current
 *   path as it was, as do `fillRect` and `strokeRect`. A path that recorded
 *   nothing is an error, not a blank.
 * - `arc`, `arcTo`, `ellipse` and `roundRect` are drawn as lines and cubics,
 *   whose points the transform moves exactly. jsPDF turns neither an arc's
 *   angles nor its radius with a rotation or an uneven scale, and has no
 *   `arcTo`, `ellipse` or `roundRect`.
 * - Transparency: jsPDF paints opaquely, keeping `globalAlpha` and a
 *   colour's alpha to itself, so painting goes through its opacity state.
 * - Dashes are scaled with the transform at each stroke; jsPDF sets them in
 *   page units.
 * - Text: sizes are exact (jsPDF rounds them down to whole points); widths
 *   are measured in the canvas's units (jsPDF's are about 3.8 times too wide
 *   in millimetres, which wraps labels early); the baseline is the em box's,
 *   as the HTML spec has it; alignment is applied before the transform, so a
 *   rotated label stays centred (jsPDF shifts it across the page); text
 *   wider than `maxWidth` is set smaller to fit, where a canvas narrows the
 *   letters and jsPDF would wrap it.
 * - A label with characters the PDF font can't draw (CJK, emoji, Arabic) is
 *   drawn as a picture of that label, made by the browser, in its box.
 * - Images are drawn as PNGs at the export's resolution. jsPDF asks for a
 *   JPEG, which loses transparency, and can't read an SVG icon. One on a
 *   turned shape is placed here: jsPDF turns it by the sine of the angle, and
 *   about the wrong point.
 * - Shadows and filters are skipped. A pattern fill falls back to its base
 *   colour (`createPattern` gives null, as for an image not yet loaded), and
 *   a gradient to its first stop.
 *
 * jsPDF's own `save` and `restore` write to every page of the document; they
 * balance, but a drawing that throws part-way leaves them open, so
 * `unwind` closes what is still open.
 */

import type { jsPDF } from 'jspdf';
import { RecordedPath, replayPath, withPathRecording, type PathTarget, type ReplayOptions } from '../../shapes/path/RecordedPath';
import { isIgnorable } from './fallbackFonts';

/** What jsPDF's `context2d` offers, as far as this uses it. */
type Context2d = CanvasRenderingContext2D & Record<string, unknown>;

/** jsPDF's transform matrix. */
interface PdfMatrix {
  sx: number;
  shy: number;
  shx: number;
  sy: number;
  tx: number;
  ty: number;
}

/** What jsPDF's context keeps per save level, as far as this reads it. */
interface ContextLayer {
  transform: PdfMatrix;
  /** The alpha of the fill and stroke colours, which jsPDF records but never paints with. */
  fillOpacity?: number;
  strokeOpacity?: number;
}

interface GStateDoc {
  GState: new (options: Record<string, number>) => unknown;
  setGState(state: unknown): unknown;
}

/** A TrueType font as jsPDF parsed it, as far as this reads it (font units). */
interface FontMetrics {
  head?: { unitsPerEm?: number };
  hhea?: { ascender?: number; decender?: number };
  os2?: { exists?: boolean; version?: number; ascent?: number; descent?: number };
  cmap?: { unicode?: { codeMap?: Record<number, number> } | null };
}

/** Canvas state jsPDF doesn't keep, per save level. */
interface Layer {
  alpha: number;
  dash: number[];
  dashOffset: number;
}

export interface PdfCanvasOptions {
  /** Pixels to the inch for images (icons, thumbnails) and labels drawn as pictures. */
  imageDpi?: number | undefined;
}

/** A canvas context over jsPDF, and `unwind`, which closes every save still open. */
export type PdfCanvasContext = CanvasRenderingContext2D & { unwind(): void };

/** The longest side, in pixels, of an image this draws. */
const MAX_IMAGE_SIDE = 4096;

/** Every shape is drawn as lines and cubics here: see the header. */
const SHIMS: ReplayOptions = { shimArcTo: true, shimEllipse: true, shimArc: true };

/** The size in a CSS font, when it's in pixels. */
function pxOf(css: string): number | null {
  const match = /(?:^|\s)(\d*\.?\d+)px(?=\s|\/|$)/i.exec(css);
  return match ? Number(match[1]) : null;
}

/** Whether an image source draws as vectors (an SVG), so it can take any number of pixels. */
function isVectorImage(source: unknown): boolean {
  return (
    typeof HTMLImageElement !== 'undefined' &&
    source instanceof HTMLImageElement &&
    /^data:image\/svg\+xml|\.svg(?:[?#]|$)/i.test(source.src)
  );
}

/** An image source's own size in pixels, or zero where it has none. */
function naturalSize(source: unknown): { width: number; height: number } {
  const s = source as { naturalWidth?: number; naturalHeight?: number; videoWidth?: number; videoHeight?: number; width?: unknown; height?: unknown };
  const width = s.naturalWidth || s.videoWidth || (typeof s.width === 'number' ? s.width : 0);
  const height = s.naturalHeight || s.videoHeight || (typeof s.height === 'number' ? s.height : 0);
  return { width, height };
}

/** `roundRect`'s radii, per corner (top left, top right, bottom right, bottom left), scaled to fit as the canvas does. */
function cornerRadii(radii: unknown, w: number, h: number): [number, number, number, number] {
  const list = (Array.isArray(radii) ? radii : [radii ?? 0]).map((r) =>
    Math.max(0, typeof r === 'number' ? r : Number((r as { x?: number } | null)?.x ?? 0)),
  );
  const [a = 0, b = a, c = a, d = b] = list;
  const corners: [number, number, number, number] = list.length === 3 ? [a, b, c, b] : [a, b, c, d];
  const width = Math.abs(w);
  const height = Math.abs(h);
  const scale = Math.min(
    1,
    width / (corners[0] + corners[1] || 1),
    width / (corners[3] + corners[2] || 1),
    height / (corners[0] + corners[3] || 1),
    height / (corners[1] + corners[2] || 1),
  );
  return corners.map((r) => r * scale) as [number, number, number, number];
}

/**
 * `doc.context2d`, wrapped. Use it only inside `withPathRecording`, so the
 * paths shapes build can be replayed.
 */
export function pdfCanvasContext(doc: jsPDF, options: PdfCanvasOptions = {}): PdfCanvasContext {
  const ctx2d = (doc as unknown as { context2d: Context2d }).context2d;
  const layerOf = () => (ctx2d as unknown as { ctx: ContextLayer }).ctx;
  const gstate = doc as unknown as GStateDoc;
  /** Points to the document's unit. */
  const k = doc.internal.scaleFactor;
  /** Image pixels to the document's unit. */
  const pixelsPerUnit = ((options.imageDpi ?? 200) / 72) * k;

  // The current point and subpath start, in the coordinates the calls give.
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let open = false;
  let layer: Layer = { alpha: 1, dash: [], dashOffset: 0 };
  const layers: Layer[] = [];
  // The CSS font and fill the handlers set, for a label drawn as a picture.
  let cssFont = '10px sans-serif';
  let fillCss: unknown = '#000000';

  /** How much the transform scales lengths: exact for an even scale, the mean for an uneven one. */
  const lengthScale = (): number => {
    const m = layerOf().transform;
    return Math.sqrt(Math.abs(m.sx * m.sy - m.shy * m.shx));
  };

  /** The font size in the calls' units (a canvas's pixels). */
  const fontSize = (): number => doc.getFontSize() / k;

  const metrics = (): FontMetrics | undefined => (doc.getFont() as unknown as { metadata?: FontMetrics }).metadata;

  /**
   * The em box as fractions of the size, as the HTML spec has it (and
   * Chromium and Firefox draw it): the font's typographic ascent and descent,
   * else its hhea ones, scaled to add up to one em. The hanging baseline is
   * 80% of the ascent, as Chromium has it.
   */
  const emBox = (): { ascent: number; descent: number; hanging: number } => {
    const m = metrics();
    const os2 = m?.os2;
    const typo = os2?.exists && (os2.version ?? 0) > 0 && os2.ascent && os2.descent ? [os2.ascent, -os2.descent] : null;
    const [a, d] = typo ?? [m?.hhea?.ascender ?? 0, -(m?.hhea?.decender ?? 0)];
    const upm = m?.head?.unitsPerEm || 1000;
    if (!(a! + d! > 0)) return { ascent: 0.8, descent: 0.2, hanging: 0.64 };
    return { ascent: a! / (a! + d!), descent: d! / (a! + d!), hanging: (0.8 * (m?.hhea?.ascender ?? a!)) / upm };
  };

  /** How far below `y` the alphabetic baseline is for `baseline`, in em. */
  const baselineShift = (baseline: string): number => {
    const box = emBox();
    switch (baseline) {
      case 'top':
        return box.ascent;
      case 'hanging':
        return box.hanging;
      case 'middle':
        return (box.ascent - box.descent) / 2;
      case 'bottom':
      case 'ideographic':
        return -box.descent;
      default:
        return 0;
    }
  };

  /** A canvas of the browser's own, for measuring text the PDF fonts can't draw. */
  let browserMeasure: OffscreenCanvasRenderingContext2D | null | undefined;
  const browserWidth = (text: string): number | null => {
    if (browserMeasure === undefined) {
      browserMeasure = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
    }
    if (!browserMeasure) return null;
    browserMeasure.font = cssFont;
    return browserMeasure.measureText(text).width;
  };

  /**
   * `text`'s advance width in the calls' units. Text the PDF's font can't draw
   * becomes a picture the browser makes (`pictureText`), so it's measured as
   * the browser draws it, and a label wraps where it does on the canvas.
   */
  const widthOf = (text: string): number =>
    (!fontHas(text) && browserWidth(text)) || doc.getStringUnitWidth(text) * fontSize();

  /** Whether the PDF's current font has every character of `text`. */
  const fontHas = (text: string): boolean => {
    const map = metrics()?.cmap?.unicode?.codeMap;
    if (!map) return true;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x0370 || isIgnorable(cp)) continue;
      if (!map[cp]) return false;
    }
    return true;
  };

  /** Paint through jsPDF's opacity state where the alpha, or the colour's, is below one. */
  const painted = (kind: 'fill' | 'stroke' | 'image', paint: () => unknown): unknown => {
    const l = layerOf();
    const fill = layer.alpha * (kind === 'image' ? 1 : (l.fillOpacity ?? 1));
    const stroke = layer.alpha * (kind === 'image' ? 1 : (l.strokeOpacity ?? 1));
    if (fill >= 1 && stroke >= 1) return paint();
    gstate.setGState(new gstate.GState({ opacity: fill, 'stroke-opacity': stroke }));
    try {
      return paint();
    } finally {
      gstate.setGState(new gstate.GState({ opacity: 1, 'stroke-opacity': 1 }));
    }
  };

  /** Set the dash for a stroke: the canvas's, scaled by the transform as the canvas scales it. */
  const applyDash = (): void => {
    const s = lengthScale();
    ctx2d.setLineDash(layer.dash.map((d) => d * s));
    ctx2d.lineDashOffset = layer.dashOffset * s;
  };

  /** Run `draw` on a path of its own, leaving the current path as it was. */
  const keepingPath = <T>(draw: () => T): T => {
    const kept = ctx2d['path'];
    try {
      ctx2d.beginPath();
      return draw();
    } finally {
      ctx2d['path'] = kept;
    }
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

  /** Add to the current path as `build` builds it, shimming what jsPDF lacks. */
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
    [cx, cy] = replayPath(path, onward, SHIMS);
    open = true;
  };

  /** `fill`, `stroke` or `clip`, with a path or on the current one. */
  const withPath =
    (method: 'fill' | 'stroke' | 'clip') =>
    (...args: unknown[]): unknown => {
      const [first, ...rest] = args;
      const call = (callArgs: unknown[]) => {
        if (method === 'stroke') applyDash();
        const paint = () => (ctx2d[method] as (...a: unknown[]) => unknown).apply(ctx2d, callArgs);
        return method === 'clip' ? paint() : painted(method, paint);
      };
      if (typeof first !== 'object' || first === null) return call(args);
      if (!(first instanceof RecordedPath) || !first.commands) {
        throw new Error(
          `pdfCanvas: ${method}(path) with a path that recorded nothing. Build it as a RecordedPath inside withPathRecording().`,
        );
      }
      return keepingPath(() => {
        replayPath(first, target, SHIMS);
        return call(rest);
      });
    };

  /** Draw a PNG in a box, turned as the transform turns it. */
  const placePng = (png: string, x: number, y: number, w: number, h: number): unknown => {
    const { sx, shy, shx, sy, tx, ty } = layerOf().transform;
    if (shy === 0 && shx === 0) return ctx2d.drawImage(png as unknown as CanvasImageSource, x, y, w, h);
    const width = w * Math.hypot(sx, shy);
    const height = h * Math.hypot(shx, sy);
    // `addImage` takes the box as it is unturned, and turns it about its lower left corner, against the clock.
    const left = x * sx + (y + h) * shx + tx;
    const bottom = x * shy + (y + h) * sy + ty;
    const rotation = (-Math.atan2(shy, sx) * 180) / Math.PI;
    return doc.addImage({ imageData: png, format: 'PNG', x: left, y: bottom - height, width, height, rotation });
  };

  /**
   * Draw `text` as a picture the browser makes, in the box the text would
   * fill. False where there's no real canvas to make it with.
   */
  const pictureText = (text: string, x: number, y: number, maxWidth: number | undefined): boolean => {
    if (typeof OffscreenCanvas === 'undefined' || typeof document === 'undefined') return false;
    const canvas = document.createElement('canvas');
    const measure = canvas.getContext('2d');
    if (!measure) return false;
    measure.font = cssFont;
    const m = measure.measureText(text);
    const ascent = m.fontBoundingBoxAscent || m.actualBoundingBoxAscent;
    const descent = m.fontBoundingBoxDescent || m.actualBoundingBoxDescent;
    // Wider than maxWidth, it's narrowed to fit, as the canvas does.
    const width = maxWidth !== undefined && maxWidth > 0 ? Math.min(m.width, maxWidth) : m.width;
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
    // The export's resolution, at this label's size on the page.
    const scale = Math.max(1, lengthScale() * pixelsPerUnit);
    canvas.width = Math.min(MAX_IMAGE_SIDE, Math.ceil(width * scale));
    canvas.height = Math.min(MAX_IMAGE_SIDE, Math.ceil((ascent + descent) * scale));
    const draw = canvas.getContext('2d')!;
    draw.scale(canvas.width / width, canvas.height / (ascent + descent));
    draw.font = cssFont;
    draw.fillStyle = typeof fillCss === 'string' ? fillCss : '#000000';
    draw.textAlign = 'left';
    draw.textBaseline = 'alphabetic';
    draw.fillText(text, 0, ascent, width);
    painted('image', () => placePng(canvas.toDataURL('image/png'), left, base - ascent, width, ascent + descent));
    return true;
  };

  /** `fillText` or `strokeText`, as a canvas sets it. */
  const drawText =
    (method: 'fillText' | 'strokeText') =>
    (rawText: unknown, x: number, y: number, maxWidth?: number): unknown => {
      const text = String(rawText);
      if (method === 'fillText' && !fontHas(text) && pictureText(text, x, y, maxWidth)) return undefined;
      const width = widthOf(text);
      const fit = maxWidth !== undefined && Number.isFinite(maxWidth) && maxWidth > 0 && width > maxWidth ? maxWidth / width : 1;
      const align = String(ctx2d.textAlign ?? 'start');
      const baseline = String(ctx2d.textBaseline ?? 'alphabetic');
      const drawn = width * fit;
      const dx = align === 'center' ? -drawn / 2 : align === 'right' || align === 'end' ? -drawn : 0;
      const dy = baselineShift(baseline) * fontSize() * fit;
      const size = doc.getFontSize();
      if (fit < 1) doc.setFontSize(size * fit);
      ctx2d.textAlign = 'left';
      ctx2d.textBaseline = 'alphabetic';
      try {
        if (method === 'strokeText') applyDash();
        return painted(method === 'fillText' ? 'fill' : 'stroke', () =>
          (ctx2d[method] as (...a: unknown[]) => unknown).call(ctx2d, text, x + dx, y + dy),
        );
      } finally {
        ctx2d.textAlign = align as CanvasTextAlign;
        ctx2d.textBaseline = baseline as CanvasTextBaseline;
        if (fit < 1) doc.setFontSize(size);
      }
    };

  /** `drawImage`, as a PNG at the export's resolution. */
  const drawImage = (source: unknown, ...numbers: number[]): unknown => {
    const natural = naturalSize(source);
    let crop: [number, number, number, number] | null = null;
    let dx: number;
    let dy: number;
    let dw: number;
    let dh: number;
    if (numbers.length >= 8) {
      crop = [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3]!];
      [dx, dy, dw, dh] = [numbers[4]!, numbers[5]!, numbers[6]!, numbers[7]!];
    } else if (numbers.length >= 4) {
      [dx, dy, dw, dh] = [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3]!];
    } else {
      [dx, dy, dw, dh] = [numbers[0]!, numbers[1]!, natural.width, natural.height];
    }
    if (!(dw > 0 && dh > 0)) return undefined;
    const m = layerOf().transform;
    const vector = isVectorImage(source) || !(natural.width > 0);
    const [haveW, haveH] = crop ? [crop[2], crop[3]] : [natural.width, natural.height];
    // A picture gains nothing from more pixels than it has; an SVG takes what the page needs.
    const side = (want: number, have: number) => Math.max(1, Math.min(MAX_IMAGE_SIDE, Math.ceil(vector ? want : Math.min(want, have))));
    const canvas = document.createElement('canvas');
    canvas.width = side(dw * Math.hypot(m.sx, m.shy) * pixelsPerUnit, haveW);
    canvas.height = side(dh * Math.hypot(m.shx, m.sy) * pixelsPerUnit, haveH);
    const draw = canvas.getContext('2d');
    if (!draw) throw new Error('pdfCanvas: no canvas to draw an image with');
    const image = source as CanvasImageSource;
    if (crop) draw.drawImage(image, crop[0], crop[1], crop[2], crop[3], 0, 0, canvas.width, canvas.height);
    else draw.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL('image/png');
    return painted('image', () => placePng(png, dx, dy, dw, dh));
  };

  const restore = (): unknown => {
    // With nothing saved, a canvas does nothing; jsPDF would write a stray Q.
    if (layers.length === 0) return undefined;
    layer = layers.pop()!;
    const result = ctx2d.restore();
    // jsPDF sets the restored font again, rounding its size down: set it exactly.
    cssFont = String(ctx2d.font);
    fillCss = ctx2d.fillStyle;
    const px = pxOf(cssFont);
    if (px !== null) doc.setFontSize(px * k);
    return result;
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
    rect: (x: number, y: number, w: number, h: number) => {
      [cx, cy, sx, sy] = [x, y, x, y];
      open = true;
      return ctx2d.rect(x, y, w, h);
    },
    arc: (x: number, y: number, r: number, s: number, e: number, ccw?: boolean) => drawPath((p) => p.arc(x, y, r, s, e, ccw)),
    arcTo: (x1: number, y1: number, x2: number, y2: number, r: number) => drawPath((p) => p.arcTo(x1, y1, x2, y2, r)),
    ellipse: (x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number, ccw?: boolean) =>
      drawPath((p) => p.ellipse(x, y, rx, ry, rot, s, e, ccw)),
    roundRect: (x: number, y: number, w: number, h: number, radii?: unknown) => {
      const [tl, tr, br, bl] = cornerRadii(radii, w, h);
      open = false;
      drawPath((p) => {
        p.moveTo(x + tl, y);
        p.arcTo(x + w, y, x + w, y + h, tr);
        p.arcTo(x + w, y + h, x, y + h, br);
        p.arcTo(x, y + h, x, y, bl);
        p.arcTo(x, y, x + w, y, tl);
        p.closePath();
      });
      // The canvas then starts a new subpath at the corner.
      ctx2d.moveTo(x, y);
      [cx, cy, sx, sy] = [x, y, x, y];
    },
    fill: withPath('fill'),
    stroke: withPath('stroke'),
    clip: withPath('clip'),
    fillRect: (x: number, y: number, w: number, h: number) =>
      keepingPath(() => painted('fill', () => ctx2d.fillRect(x, y, w, h))),
    strokeRect: (x: number, y: number, w: number, h: number) =>
      keepingPath(() => {
        applyDash();
        return painted('stroke', () => ctx2d.strokeRect(x, y, w, h));
      }),
    fillText: drawText('fillText'),
    strokeText: drawText('strokeText'),
    measureText: (rawText: unknown) => {
      const width = widthOf(String(rawText));
      const box = emBox();
      const em = fontSize();
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: box.ascent * em,
        actualBoundingBoxDescent: box.descent * em,
        fontBoundingBoxAscent: box.ascent * em,
        fontBoundingBoxDescent: box.descent * em,
        emHeightAscent: box.ascent * em,
        emHeightDescent: box.descent * em,
        hangingBaseline: box.hanging * em,
        alphabeticBaseline: 0,
        ideographicBaseline: -box.descent * em,
      } as TextMetrics;
    },
    drawImage,
    setLineDash: (segments: number[]) => {
      if (!segments.every((d) => Number.isFinite(d) && d >= 0)) return;
      // An odd list repeats, as the canvas keeps it.
      layer.dash = segments.length % 2 ? [...segments, ...segments] : [...segments];
    },
    getLineDash: () => [...layer.dash],
    save: () => {
      layers.push({ ...layer, dash: [...layer.dash] });
      return ctx2d.save();
    },
    restore,
    unwind: () => {
      while (layers.length > 0) restore();
    },
    // A pattern fill keeps its base colour: see the header.
    createPattern: () => null,
  };

  const ignored = new Set(['shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'filter']);

  return new Proxy(ctx2d, {
    get(raw, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop];
      if (prop === 'globalAlpha') return layer.alpha;
      if (prop === 'lineDashOffset') return layer.dashOffset;
      const value = Reflect.get(raw, prop);
      return typeof value === 'function' ? value.bind(raw) : value;
    },
    set(raw, prop, value) {
      switch (prop) {
        case 'globalAlpha': {
          const alpha = Number(value);
          // A canvas ignores an alpha outside 0 to 1.
          if (Number.isFinite(alpha) && alpha >= 0 && alpha <= 1) layer.alpha = alpha;
          return true;
        }
        case 'lineDashOffset':
          if (Number.isFinite(Number(value))) layer.dashOffset = Number(value);
          return true;
        case 'font': {
          cssFont = String(value);
          Reflect.set(raw, prop, value);
          const px = pxOf(cssFont);
          if (px !== null) doc.setFontSize(px * k);
          return true;
        }
        case 'miterLimit':
          if (Number(value) > 0) doc.setLineMiterLimit(Number(value));
          return Reflect.set(raw, prop, value);
        case 'fillStyle':
          fillCss = value;
          return Reflect.set(raw, prop, value);
        default:
          if (typeof prop === 'string' && ignored.has(prop)) return true;
          return Reflect.set(raw, prop, value);
      }
    },
  }) as unknown as PdfCanvasContext;
}
