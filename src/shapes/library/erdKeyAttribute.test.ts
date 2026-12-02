/**
 * An ERD key attribute's name is underlined (Shape Library Quality Review,
 * finding D). The underline was a fixed line in the outline, 30% below the
 * centre and half the width: it struck through a label that wrapped, and
 * never matched the text. Now the label renderer underlines each line, as
 * wide as the line.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderLabel } from '../label/renderLabel';
import { mergeLabelSpec } from '../label/LabelSpec';
import { RECT_LABEL_SPEC } from '../label/specs';
import { clearMeasureCache } from '../label/measureCache';
import { withPathRecording } from '../path/RecordedPath';
import { createShapeHandler } from './LibraryShapeHandler';
import { erdShapes } from './erdShapes';
import { Vec2 } from '../../math/Vec2';
import type { LibraryShape } from '../Shape';

/** A context that measures `chars * px * 0.5` and records the strokes' segments. */
function recordingContext() {
  const segments: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  const texts: Array<{ text: string; x: number; y: number }> = [];
  let from = { x: 0, y: 0 };
  let pending: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: 'center', textBaseline: 'middle',
    globalAlpha: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    beginPath: () => { pending = []; },
    moveTo: (x: number, y: number) => { from = { x, y }; },
    lineTo: (x: number, y: number) => { pending.push({ x0: from.x, y0: from.y, x1: x, y1: y }); from = { x, y }; },
    stroke: (path?: unknown) => { if (path === undefined) segments.push(...pending); },
    fill: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(), roundRect: vi.fn(), setLineDash: vi.fn(), strokeText: vi.fn(),
    fillText: (text: string, x: number, y: number) => void texts.push({ text, x, y }),
    measureText(text: string) {
      const px = parseInt(ctx.font, 10) || 0;
      return { width: text.length * px * 0.5 } as TextMetrics;
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, segments, texts };
}

beforeEach(() => clearMeasureCache());

describe('a label spec can underline its text (renderLabel)', () => {
  const input = { boxWidth: 60 / 0.85, boxHeight: 1000, fontSize: 10, color: '#123456', offsetX: 0, offsetY: 0 };

  it('under every line, as wide as the line, just below it', () => {
    const { ctx, segments, texts } = recordingContext();
    renderLabel(ctx, { ...input, text: 'Customer identifier', spec: mergeLabelSpec(RECT_LABEL_SPEC, { underline: true }) });
    expect(texts.length).toBe(2);
    expect(segments.length).toBe(2);
    texts.forEach((t, i) => {
      const width = t.text.length * 10 * 0.5;
      expect(segments[i]!.x1 - segments[i]!.x0).toBeCloseTo(width);
      expect((segments[i]!.x0 + segments[i]!.x1) / 2).toBeCloseTo(t.x);
      expect(segments[i]!.y0).toBeGreaterThan(t.y);
      expect(segments[i]!.y0).toBeLessThan(t.y + 10);
    });
    expect((ctx as unknown as { strokeStyle: string }).strokeStyle).toBe('#123456');
  });

  it('follows the alignment', () => {
    const { ctx, segments, texts } = recordingContext();
    renderLabel(ctx, { ...input, text: 'id', spec: mergeLabelSpec(RECT_LABEL_SPEC, { underline: true, align: 'left' }) });
    expect(segments[0]!.x0).toBeCloseTo(texts[0]!.x);
  });

  it('draws nothing extra without it', () => {
    const { ctx, segments } = recordingContext();
    renderLabel(ctx, { ...input, text: 'Customer identifier', spec: RECT_LABEL_SPEC });
    expect(segments).toHaveLength(0);
  });
});

describe('the ERD key attribute', () => {
  const definition = erdShapes.find((d) => d.type === 'erd-key-attribute')!;

  it('has no line in its outline any more: only the ellipse', () => {
    const path = withPathRecording(() => definition.pathBuilder(100, 50, {} as LibraryShape));
    const ops = (path as unknown as { commands: Array<[string, ...number[]]> }).commands.map((c) => c[0]);
    expect(ops.length).toBeGreaterThan(0);
    expect(ops).not.toContain('lineTo');
    expect(ops.filter((op) => op === 'moveTo')).toHaveLength(1);
  });

  it('underlines its name: two lines when it wraps, none through the text', () => {
    const handler = createShapeHandler(definition);
    const shape = { ...handler.create(new Vec2(0, 0), 'k'), label: 'Customer identifier', labelColor: '#000000' } as LibraryShape;
    const { ctx, segments, texts } = recordingContext();
    handler.render(ctx, shape);
    expect(texts.length).toBe(2);
    const underlines = segments.filter((s) => s.y0 === s.y1);
    expect(underlines).toHaveLength(2);
    texts.forEach((t, i) => expect(underlines[i]!.y0).toBeGreaterThan(t.y));
  });

  it('a plain attribute is not underlined', () => {
    const plain = erdShapes.find((d) => d.type === 'erd-attribute')!;
    const handler = createShapeHandler(plain);
    const { ctx, segments } = recordingContext();
    handler.render(ctx, { ...handler.create(new Vec2(0, 0), 'a'), label: 'Customer identifier' } as LibraryShape);
    expect(segments.filter((s) => s.y0 === s.y1)).toHaveLength(0);
  });
});
