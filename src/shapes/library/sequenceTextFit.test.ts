/**
 * A lifeline's header, a time constraint and a continuation widen to fit their
 * text instead of squeezing it: an edit writes the width the text needs, about
 * the shape's centre, so a lifeline's line (and what sits on it) stays put.
 * Fit to content fits the width; the height, a lifeline's length included, is
 * the shape's own.
 */
import { describe, expect, it } from 'vitest';
import { contentFit, fittedToContent, withGrowToFitUpdate } from './growToFit';
import { sequenceTextWidth } from './sequenceTextFit';
import { seqContinuationShape, seqLifelineShape, seqTimeConstraintShape } from './sequenceDiagramShapes';
import type { LibraryShape } from '../Shape';

/** 0.6 of the size per character. */
const measure = (text: string, font: string) => text.length * Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]) * 0.6;

function shape(type: string, extra: Partial<LibraryShape> = {}): LibraryShape {
  return { id: 's', type, x: 200, y: 300, width: 100, height: 300, rotation: 0, customProperties: {}, ...extra } as unknown as LibraryShape;
}
const lifeline = (extra: Partial<LibraryShape> = {}) => shape('seq-lifeline', extra);
const NAME = 'OrderFulfilmentService';

describe('the width a sequence shape needs for its text', () => {
  it("is a lifeline's name at its header's size, with 12px a side, as an import sizes it", () => {
    // 14px: the header is 50 tall (min(14, 50 × 0.35) = 14).
    expect(sequenceTextWidth(lifeline({ label: NAME }), measure)).toBe(Math.ceil(NAME.length * 14 * 0.6) + 24);
    // Its own name wins over the label, as drawn.
    expect(sequenceTextWidth(lifeline({ label: 'x', customProperties: { objectName: NAME } }), measure)).toBe(Math.ceil(NAME.length * 8.4) + 24);
  });

  it("covers the whole header: name : type, and the stereotype's line", () => {
    const typed = lifeline({ customProperties: { objectName: 'svc', objectType: NAME } });
    expect(sequenceTextWidth(typed, measure)).toBe(Math.ceil(`svc : ${NAME}`.length * 8.4) + 24);
    const stereotyped = lifeline({ customProperties: { objectName: 'a', stereotype: 'x'.repeat(40) } });
    expect(sequenceTextWidth(stereotyped, measure)).toBe(Math.ceil(`«${'x'.repeat(40)}»`.length * 14 * 0.85 * 0.6) + 24);
  });

  it('follows a short header: a lifeline 30 tall draws its name at 10.5px', () => {
    expect(sequenceTextWidth(lifeline({ height: 30, label: NAME }), measure)).toBe(Math.ceil(NAME.length * 10.5 * 0.6) + 24);
  });

  it("is a time constraint's expression in its monospace, and a continuation's label between its round ends, 6px a side", () => {
    const time = shape('seq-time-constraint', { height: 20, customProperties: { minTime: '100', maxTime: '2500', unit: 'ms' } });
    expect(sequenceTextWidth(time, measure)).toBe(Math.ceil('{100..2500ms}'.length * 11 * 0.6) + 12);
    // The round ends take the height between them.
    const cont = shape('seq-continuation', { height: 30, customProperties: { continuationLabel: 'awaiting payment' } });
    expect(sequenceTextWidth(cont, measure)).toBe(Math.ceil('awaiting payment'.length * 14 * 0.6) + 30 + 12);
  });

  it('is nothing for other shapes', () => {
    expect(sequenceTextWidth(shape('seq-activation'), measure)).toBeNull();
    expect(sequenceTextWidth(shape('rectangle'), measure)).toBeNull();
  });
});

describe('growing to fit', () => {
  it('widens a lifeline about its line for a long name, keeping its length; one update', () => {
    const before = lifeline();
    const update = withGrowToFitUpdate(before, { label: NAME }, measure);
    expect(update.label).toBe(NAME);
    expect(update.width).toBe(sequenceTextWidth({ ...before, label: NAME }, measure));
    expect(update.width).toBeGreaterThan(100);
    // The centre, and so the dashed line, stays; so does the length.
    expect(update.x ?? before.x).toBe(200);
    expect(update.y ?? before.y).toBe(300);
    expect(update.height ?? before.height).toBe(300);
  });

  it('leaves the size alone while the text fits, and never narrows', () => {
    expect(Object.keys(withGrowToFitUpdate(lifeline(), { label: 'A' }, measure))).toEqual(['label']);
    const wide = lifeline({ width: 400 });
    expect(Object.keys(withGrowToFitUpdate(wide, { label: NAME }, measure))).toEqual(['label']);
  });

  it('widens a time constraint and a continuation about their centres', () => {
    const time = shape('seq-time-constraint', { width: 60, height: 20 });
    const t = withGrowToFitUpdate(time, { customProperties: { duration: '2500', unit: 'ms' } }, measure);
    expect(t.width).toBe(Math.ceil('{2500ms}'.length * 6.6) + 12);
    expect([t.x, t.y, t.height]).toEqual([undefined, undefined, undefined]);
    const cont = shape('seq-continuation', { width: 100, height: 30 });
    const c = withGrowToFitUpdate(cont, { customProperties: { continuationLabel: 'awaiting payment approval' } }, measure);
    expect(c.width).toBeGreaterThan(100);
    expect([c.x, c.y, c.height]).toEqual([undefined, undefined, undefined]);
  });

  it("isn't a size for other shapes: their update is unchanged", () => {
    const update = { label: NAME };
    expect(withGrowToFitUpdate(shape('rectangle'), update, measure)).toBe(update);
  });
});

describe('Fit to content', () => {
  it("fits a lifeline's width to its header, not below the palette's, and keeps its length", () => {
    const wide = lifeline({ width: 400, label: 'A' });
    expect(fittedToContent(wide, { width: 100, height: 50 }, measure)).toEqual({ width: 100 });
    const narrow = lifeline({ width: 60, label: NAME });
    expect(fittedToContent(narrow, { width: 100, height: 50 }, measure)).toEqual({ width: sequenceTextWidth(narrow, measure) });
    // A short lifeline keeps its height too, below the palette's or not.
    const short = lifeline({ width: 60, height: 40, label: NAME });
    expect(fittedToContent(short, { width: 100, height: 50 }, measure)!.height).toBeUndefined();
  });

  it('has nothing to do for one that fits exactly', () => {
    const exact = lifeline({ label: NAME });
    const fitted = { ...exact, width: sequenceTextWidth(exact, measure)! };
    expect(fittedToContent(fitted, { width: 100, height: 50 }, measure)).toBeNull();
  });

  it('reports the width, with the height the shape has, resized about its centre', () => {
    expect(contentFit(lifeline({ label: NAME }), measure)).toEqual({
      width: sequenceTextWidth(lifeline({ label: NAME }), measure),
      height: 300,
      widthOnly: true,
      aboutCentre: true,
    });
  });
});

/** A context that takes any call; records each text drawn, its font and its max width. */
function textRecorder() {
  const texts: Array<{ text: string; font: string; maxWidth: number | undefined }> = [];
  const state: Record<string | symbol, unknown> = { font: '10px sans-serif' };
  const ctx = new Proxy(state, {
    get: (target, prop) => {
      if (prop === 'fillText') return (text: string, _x: number, _y: number, maxWidth?: number) => texts.push({ text, font: String(target['font']), maxWidth });
      if (prop === 'measureText') return (text: string) => ({ width: measure(text, String(target['font'])) });
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => undefined;
    },
    set: (target, prop, value) => {
      target[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, texts };
}

describe('a fitted shape draws its text whole', () => {
  it.each([
    ['a lifeline', seqLifelineShape, lifeline({ label: NAME })],
    ['a typed, stereotyped lifeline', seqLifelineShape, lifeline({ customProperties: { objectName: 'svc', objectType: NAME, stereotype: 'boundary' } })],
    ['a time constraint', seqTimeConstraintShape, shape('seq-time-constraint', { height: 20, customProperties: { minTime: '100', maxTime: '2500', unit: 'ms' } })],
    ['a continuation', seqContinuationShape, shape('seq-continuation', { height: 30, customProperties: { continuationLabel: 'awaiting payment approval' } })],
  ])('%s', (_name, definition, before) => {
    const fitted = { ...before, ...withGrowToFitUpdate({ ...before, width: 20 }, {}, measure) } as LibraryShape;
    const { ctx, texts } = textRecorder();
    definition.customRender!(ctx, fitted, definition.pathBuilder(fitted.width, fitted.height) as unknown as Path2D);
    expect(texts.length).toBeGreaterThan(0);
    for (const { text, font, maxWidth } of texts) {
      expect(maxWidth, `"${text}" has a max width`).toBeDefined();
      expect(measure(text, font), `"${text}" fits`).toBeLessThanOrEqual(maxWidth!);
    }
  });
});
