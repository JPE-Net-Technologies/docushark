/** A label that starts with `=`: drawn as the equation's picture, placed as text is, or as its source. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LabelEquation } from '../../utils/equationLabel';
import type { EquationPicture } from '../../utils/equationPicture';

const labelEquation = vi.fn<(latex: string, color: string) => LabelEquation>();
vi.mock('../../utils/equationLabel', () => ({ labelEquation }));

const { renderLabel } = await import('./renderLabel');
const { RECT_LABEL_SPEC, CONNECTOR_LABEL_SPEC, GROUP_LABEL_SPEC } = await import('./specs');
const { clearMeasureCache } = await import('./measureCache');

/** 5 em wide, 1 em above its baseline and half an em below, with 0.3 em of room around. */
const image = {} as HTMLImageElement;
const picture: EquationPicture = { image, width: 5, ascent: 1, depth: 0.5, pictureWidth: 5.6, pictureHeight: 2.1, aside: 0.3, baseline: 1.3 };

function makeCtx() {
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: '', textBaseline: '',
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), beginPath: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
    fillRect: vi.fn(), strokeRect: vi.fn(), roundRect: vi.fn(), drawImage: vi.fn(),
    drawn: [] as Array<[string, string]>,
    fillText: vi.fn((text: string) => ctx.drawn.push([text, ctx.fillStyle])),
    measureText: (text: string) => ({ width: text.length * (parseInt(ctx.font, 10) || 0) * 0.5 }),
  };
  return ctx;
}
const draw = (ctx: ReturnType<typeof makeCtx>, input: Partial<Parameters<typeof renderLabel>[1]>) =>
  renderLabel(ctx as unknown as CanvasRenderingContext2D, {
    spec: RECT_LABEL_SPEC, boxWidth: 200, boxHeight: 100, fontSize: 10, color: '#112233', offsetX: 0, offsetY: 0, text: '=E = mc^2', ...input,
  });
/** Where the equation's own box was put: its left, top, right and bottom. */
function placed(ctx: ReturnType<typeof makeCtx>): number[] {
  const [, x, y] = ctx.drawImage.mock.calls[0]! as [unknown, number, number];
  const left = x + picture.aside * 10;
  const top = y + (picture.baseline - picture.ascent) * 10;
  return [left, top, left + 50, top + 15].map((n) => Math.round(n * 1000) / 1000);
}

describe('an equation label', () => {
  beforeEach(() => {
    clearMeasureCache();
    labelEquation.mockReset().mockReturnValue({ state: 'ready', picture });
  });

  it('draws the equation’s picture in the label’s colour and size, in the middle of the shape', () => {
    const ctx = makeCtx();
    draw(ctx, {});
    expect(labelEquation).toHaveBeenCalledWith('E = mc^2', '#112233');
    expect(ctx.drawImage.mock.calls[0]![0]).toBe(image);
    expect(ctx.drawImage.mock.calls[0]!.slice(3)).toEqual([56, 21]);
    expect(placed(ctx)).toEqual([-25, -7.5, 25, 7.5]);
    expect(ctx.fillText).not.toHaveBeenCalled();
    expect(ctx.save.mock.calls.length).toBe(ctx.restore.mock.calls.length);
  });

  it('goes to the side its label is aligned to', () => {
    const { w = 1, h = 1 } = RECT_LABEL_SPEC.insetRatio ?? {};
    const [right, bottom] = [(200 * w) / 2, (100 * h) / 2];
    const at = (align: 'left' | 'center' | 'right', verticalAlign: 'top' | 'middle' | 'bottom') => {
      const ctx = makeCtx();
      draw(ctx, { spec: { ...RECT_LABEL_SPEC, align, verticalAlign } });
      return placed(ctx);
    };
    expect(at('left', 'top')).toEqual([-right, -bottom, -right + 50, -bottom + 15]);
    expect(at('right', 'bottom')).toEqual([right - 50, bottom - 15, right, bottom]);
  });

  it('shows its source until the picture is ready, laid out as any label', () => {
    labelEquation.mockReturnValue({ state: 'loading', picture: null });
    const ctx = makeCtx();
    draw(ctx, { text: '=\\alpha + \\beta', boxWidth: 60 / 0.85 });
    expect(ctx.drawn).toEqual([['\\alpha +', '#112233'], ['\\beta', '#112233']]);
  });

  it('shows its source when KaTeX or a font didn’t load, and in KaTeX’s red when it can’t be read', () => {
    labelEquation.mockReturnValue({ state: 'failed', picture: null });
    const failed = makeCtx();
    draw(failed, {});
    expect(failed.drawn).toEqual([['E = mc^2', '#112233']]);
    labelEquation.mockReturnValue({ state: 'unreadable', picture: null });
    const unreadable = makeCtx();
    draw(unreadable, { text: '=\\frac{a' });
    expect(unreadable.drawn).toEqual([['\\frac{a', '#cc0000']]);
  });

  it('follows a group label’s corner, and gets its background', () => {
    const ctx = makeCtx();
    draw(ctx, {
      spec: GROUP_LABEL_SPEC, background: '#ffffff', backgroundRound: true, backgroundPadX: 8, backgroundPadY: 8,
      anchor: { textAlign: 'left', textBaseline: 'bottom' },
    });
    expect(placed(ctx)).toEqual([0, -15, 50, 0]);
    expect(ctx.roundRect).toHaveBeenCalledWith(-4, -19, 58, 23, 4);
  });

  it('sits in the middle of a connector’s label', () => {
    const ctx = makeCtx();
    draw(ctx, { spec: CONNECTOR_LABEL_SPEC, anchor: { textAlign: 'center', textBaseline: 'middle' } });
    expect(placed(ctx)).toEqual([-25, -7.5, 25, 7.5]);
  });
});
