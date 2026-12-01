/**
 * Shapes drawn as PDF vectors through their own handlers (DSK-44). jsdom has
 * no canvas, but jsPDF's context2d needs none: it writes PDF operators,
 * which these tests read back from the page's content.
 */
import { describe, it, expect } from 'vitest';
import { jsPDF } from 'jspdf';
import { pdfCanvasContext } from './pdfCanvas';
import { withPathRecording } from '../../shapes/path/RecordedPath';
import { shapeRegistry } from '../../shapes/ShapeRegistry';
import type { Shape } from '../../shapes/Shape';
import '../../shapes/Rectangle';
import '../../shapes/Ellipse';

function rect(overrides: Record<string, unknown> = {}): Shape {
  return {
    id: 'r',
    type: 'rectangle',
    x: 50,
    y: 40,
    width: 60,
    height: 30,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    fill: '#3366cc',
    stroke: '#000000',
    strokeWidth: 1,
    cornerRadius: 0,
    ...overrides,
  } as unknown as Shape;
}

/** The page's content stream, as jsPDF has it. */
function content(doc: jsPDF): string {
  return (doc.internal as unknown as { pages: string[][] }).pages[1]!.join('\n');
}

/** How many times a PDF operator appears at the end of a line. */
function ops(doc: jsPDF, op: string): number {
  return content(doc).split('\n').filter((line) => line.trim().endsWith(` ${op}`) || line.trim() === op).length;
}

function draw(shape: Shape, before?: (ctx: CanvasRenderingContext2D) => void): jsPDF {
  const doc = new jsPDF({ unit: 'pt' });
  const ctx = pdfCanvasContext(doc);
  withPathRecording(() => {
    before?.(ctx);
    shapeRegistry.getHandler(shape.type).render(ctx, shape);
  });
  return doc;
}

describe('pdfCanvasContext (DSK-44)', () => {
  it('draws a rectangle as a filled and stroked path', () => {
    const doc = draw(rect());
    expect(ops(doc, 'm')).toBeGreaterThan(0);
    expect(ops(doc, 'l')).toBeGreaterThanOrEqual(3);
    expect(content(doc)).toMatch(/\b(f|B|f\*|B\*)\s*$/m);
    expect(content(doc)).toMatch(/\bS\s*$/m);
  });

  it('draws rounded corners as curves', () => {
    const doc = draw(rect({ cornerRadius: 8 }));
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(4);
  });

  it('draws an ellipse as curves', () => {
    const doc = draw({ ...rect(), type: 'ellipse', radiusX: 30, radiusY: 15 } as unknown as Shape);
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(4);
  });

  it('draws translucency through the PDF graphics state', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(10, 10, 20, 20);
      ctx.globalAlpha = 1;
      ctx.fillRect(40, 10, 20, 20);
    });
    const output = doc.output();
    expect(output).toMatch(/\/ca 0\.5/);
    expect(output).toMatch(/\/ca 1\b/);
  });

  it('keeps a translucent shape translucent', () => {
    const output = draw(rect({ opacity: 0.4 }), (ctx) => {
      ctx.globalAlpha = 0.4;
    }).output();
    expect(output).toMatch(/\/ca 0\.4/);
  });

  it('skips shadows rather than failing', () => {
    expect(() =>
      draw(rect(), (ctx) => {
        ctx.shadowColor = 'rgba(0,0,0,0.3)';
        ctx.shadowBlur = 4;
      }),
    ).not.toThrow();
  });

  it('draws roundRect and arcTo from the current point', () => {
    const doc = new jsPDF({ unit: 'pt' });
    const ctx = pdfCanvasContext(doc);
    withPathRecording(() => {
      ctx.beginPath();
      ctx.roundRect(10, 10, 80, 40, 6);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(100, 10);
      ctx.arcTo(140, 10, 140, 50, 10);
      ctx.stroke();
    });
    expect(ops(doc, 'c')).toBeGreaterThanOrEqual(5);
  });
});
