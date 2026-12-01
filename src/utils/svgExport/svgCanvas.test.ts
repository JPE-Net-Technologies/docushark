/**
 * The canvas context that writes SVG (DSK-44): what each canvas call becomes.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { svgCanvasContext, type SvgCanvasContext } from './svgCanvas';
import { RecordedPath, withPathRecording } from '../../shapes/path/RecordedPath';

afterEach(() => vi.unstubAllGlobals());

function draw(steps: (ctx: SvgCanvasContext) => void): string {
  const ctx = svgCanvasContext();
  withPathRecording(() => steps(ctx));
  const { defs, body } = ctx.svg();
  return defs + body;
}

/** The `d` of every path, in order. */
const paths = (svg: string) => [...svg.matchAll(/<path d="([^"]*)"/g)].map((m) => m[1]);

describe('svgCanvasContext (DSK-44)', () => {
  it('writes a path in the user space of its transform, with that transform', () => {
    const svg = draw((ctx) => {
      ctx.translate(100, 50);
      ctx.rotate(Math.PI / 2);
      ctx.fillStyle = '#3366cc';
      ctx.beginPath();
      ctx.rect(0, 0, 20, 10);
      ctx.fill();
    });
    expect(svg).toContain('<path d="M0 0L20 0L20 10L0 10Z" fill="#3366cc" transform="matrix(0 1 -1 0 100 50)"/>');
  });

  it('keeps points where they were added, as the canvas does, even if the transform changes before the fill', () => {
    const svg = draw((ctx) => {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.translate(10, 0);
      ctx.lineTo(0, 10);
      ctx.translate(-10, 0);
      ctx.fill();
    });
    expect(paths(svg)).toEqual(['M0 0L10 10']);
  });

  it('strokes with its width and dashes in user space, so the transform scales them as the canvas does', () => {
    const svg = draw((ctx) => {
      ctx.scale(0.5, 0.5);
      ctx.lineWidth = 4;
      ctx.setLineDash([10, 4]);
      ctx.lineDashOffset = 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(100, 0);
      ctx.stroke();
    });
    expect(svg).toMatch(/fill="none" stroke="#000000" stroke-width="4"[^>]* stroke-dasharray="10 4" stroke-dashoffset="2" transform="matrix\(0\.5 0 0 0\.5 0 0\)"/);
  });

  it('paints with a colour as hex and its alpha times globalAlpha', () => {
    const svg = draw((ctx) => {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = 'rgba(255, 0, 0, 0.5)';
      ctx.fillRect(0, 0, 10, 10);
    });
    expect(svg).toContain('fill="#ff0000" fill-opacity="0.25"');
  });

  it('ignores a colour the canvas would ignore, keeping the paint before', () => {
    // The browser's canvas, which reads hex and "red" only.
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          let fill = '#000000';
          return {
            get fillStyle() {
              return fill;
            },
            set fillStyle(v: string) {
              if (/^#[0-9a-f]{6}$/i.test(v)) fill = v.toLowerCase();
              else if (v === 'red') fill = '#ff0000';
            },
          };
        }
      },
    );
    const svg = draw((ctx) => {
      ctx.fillStyle = 'red';
      ctx.fillStyle = 'not-a-colour';
      ctx.fillRect(0, 0, 10, 10);
    });
    expect(svg).toContain('fill="#ff0000"');
  });

  it('draws nothing for a transparent paint', () => {
    expect(draw((ctx) => {
      ctx.fillStyle = 'transparent';
      ctx.fillRect(0, 0, 10, 10);
    })).toBe('');
  });

  it("clips what follows until the save's restore", () => {
    const svg = draw((ctx) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, 50, 50);
      ctx.clip();
      ctx.fillRect(0, 0, 100, 100);
      ctx.restore();
      ctx.fillRect(200, 0, 10, 10);
    });
    const id = svg.match(/<clipPath id="([^"]+)"/)?.[1];
    expect(id).toBeDefined();
    const group = svg.match(new RegExp(`<g clip-path="url\\(#${id}\\)">(.*?)</g>`))?.[1] ?? '';
    expect(group).toContain('M0 0L100 0L100 100L0 100Z');
    expect(group).not.toContain('M200 0');
    expect(svg).toContain('M200 0L210 0L210 10L200 10Z');
  });

  it("keeps an outer clip open through an inner save, and closes it at its own restore", () => {
    const svg = draw((ctx) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, 50, 50);
      ctx.clip();
      ctx.save();
      ctx.restore();
      ctx.fillRect(0, 0, 100, 100);
      ctx.restore();
      ctx.fillRect(200, 0, 10, 10);
    });
    const group = svg.match(/<g clip-path="url\(#[^)]+\)">(.*?)<\/g>/)?.[1] ?? '';
    expect(group).toContain('M0 0L100 0L100 100L0 100Z');
    expect(group).not.toContain('M200 0');
  });

  it('restores nothing when nothing is saved, as a canvas does', () => {
    const ctx = svgCanvasContext();
    ctx.restore();
    ctx.fillRect(0, 0, 10, 10);
    expect(ctx.svg().body).toContain('M0 0L10 0L10 10L0 10Z');
  });

  it('draws arcs as cubics, so any transform moves them exactly', () => {
    const svg = draw((ctx) => {
      ctx.scale(2, 1);
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, Math.PI * 2);
      ctx.fill();
    });
    const [d] = paths(svg);
    expect(d).not.toMatch(/A/);
    expect(d!.match(/C/g)).toHaveLength(4);
    expect(svg).toContain('transform="matrix(2 0 0 1 0 0)"');
  });

  it('fills a path of its own, leaving the current path for a later stroke', () => {
    const svg = draw((ctx) => {
      const other = new RecordedPath();
      other.rect(300, 300, 10, 10);
      ctx.beginPath();
      ctx.moveTo(10, 10);
      ctx.lineTo(60, 10);
      ctx.fill(other);
      ctx.stroke();
    });
    expect(paths(svg)).toEqual(['M300 300L310 300L310 310L300 310Z', 'M10 10L60 10']);
  });

  it("refuses a path that recorded nothing, rather than drawing what's left in the context", () => {
    const ctx = svgCanvasContext();
    const unrecorded = new RecordedPath();
    unrecorded.rect(0, 0, 10, 10);
    expect(() => ctx.fill(unrecorded)).toThrow(/recorded nothing/);
  });

  it('sets text as text: its font, its anchor, escaped', () => {
    const svg = draw((ctx) => {
      ctx.font = "bold 14px 'Inter', sans-serif";
      ctx.textAlign = 'center';
      ctx.fillStyle = '#112233';
      ctx.fillText('<a> & "b"', 50, 20);
    });
    expect(svg).toContain('font-family="&apos;Inter&apos;, sans-serif" font-size="14" font-weight="bold" text-anchor="middle" fill="#112233"');
    expect(svg).toContain('>&lt;a&gt; &amp; &quot;b&quot;</text>');
  });

  it('narrows text to maxWidth as the canvas does', () => {
    const svg = draw((ctx) => {
      ctx.font = '20px sans-serif';
      ctx.fillText('A long class name', 0, 20, 30);
    });
    expect(svg).toContain('textLength="30" lengthAdjust="spacingAndGlyphs"');
  });

  it('moves text to its alphabetic baseline', () => {
    const svg = draw((ctx) => {
      ctx.font = '20px sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText('Hg', 0, 100);
    });
    // Without a canvas to measure with (tests), the em box's ascent is 0.8 em.
    expect(svg).toContain('y="116"');
  });

  it('writes a gradient fill as an SVG gradient in the same user space', () => {
    const svg = draw((ctx) => {
      const gradient = ctx.createLinearGradient(0, 0, 100, 0);
      gradient.addColorStop(0, '#ff0000');
      gradient.addColorStop(1, 'rgba(0, 0, 255, 0.5)');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 100, 20);
    });
    expect(svg).toMatch(/<linearGradient id="([^"]+)" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"><stop offset="0" stop-color="#ff0000"\/><stop offset="1" stop-color="#0000ff" stop-opacity="0\.5"\/><\/linearGradient>/);
    const id = svg.match(/<linearGradient id="([^"]+)"/)?.[1];
    expect(svg).toContain(`fill="url(#${id})"`);
  });

  it('embeds an image whose source is a data URL as it is, so an SVG icon stays vector', () => {
    const img = document.createElement('img');
    const src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>';
    img.src = src;
    Object.defineProperty(img, 'naturalWidth', { value: 24 });
    Object.defineProperty(img, 'naturalHeight', { value: 24 });
    const svg = draw((ctx) => {
      ctx.globalAlpha = 0.5;
      ctx.drawImage(img, 10, 10, 48, 48);
    });
    expect(svg).toContain('<g opacity="0.5"><svg x="10" y="10" width="48" height="48" viewBox="0 0 24 24" preserveAspectRatio="none">');
    expect(svg).toContain(`href="data:image/svg+xml;utf8,&lt;svg xmlns=&quot;http://www.w3.org/2000/svg&quot; width=&quot;24&quot; height=&quot;24&quot;/&gt;"`);
  });

  it('names elements after the drawing: the same drawing gives the same SVG, two different ones never share an id', () => {
    const clipId = (size: number) =>
      draw((ctx) => {
        ctx.rect(0, 0, size, size);
        ctx.clip();
      }).match(/<clipPath id="([^"]+)"/)?.[1];
    expect(clipId(1)).toMatch(/^dsk[0-9a-f]{8}-c1$/);
    expect(clipId(1)).toBe(clipId(1));
    expect(clipId(1)).not.toBe(clipId(2));
  });
});
