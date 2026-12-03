/**
 * The width of text in a CSS font (`bold 14px Inter`), measured outside a
 * render pass: for the bounds of text drawn outside a shape, and for shapes
 * that grow to fit their content (DSK-300). Where there's no canvas (tests,
 * scripts), an estimate: 0.6 of the size per character.
 */
export type FontMeasurer = (text: string, font: string) => number;

/** The measuring context: undefined until first asked for, null where there's no canvas. */
let context: CanvasRenderingContext2D | null | undefined;

function measuringContext(): CanvasRenderingContext2D | null {
  if (context === undefined) {
    try {
      context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    } catch {
      context = null;
    }
  }
  return context;
}

export const measureFontText: FontMeasurer = (text, font) => {
  const ctx = measuringContext();
  if (ctx && typeof ctx.measureText === 'function') {
    ctx.font = font;
    return ctx.measureText(text).width;
  }
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 10);
  return text.length * size * 0.6;
};
