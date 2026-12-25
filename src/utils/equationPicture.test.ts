/**
 * An equation's picture, with the real KaTeX, stylesheet and fonts. jsdom has no
 * layout, so the boxes come from the sizes KaTeX writes on its struts. What the
 * pictures look like takes a browser to see.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DIST = path.resolve(process.cwd(), 'node_modules/katex/dist');
const SHEET = readFileSync(path.join(DIST, 'katex.min.css'), 'utf8').replace(/url\(fonts\//g, 'url(/node_modules/katex/dist/fonts/');
vi.mock('katex/dist/katex.min.css?inline', () => ({ default: SHEET }));

const PX = 124;
const BASELINE = 500;

/** The boxes a browser would lay out, near enough: each piece as wide as its text is long, struts as KaTeX sized them. */
function fakeLayout(): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const em = 1.21 * PX;
    const style = (this as HTMLElement).style;
    if (this.classList.contains('equation-baseline')) return new DOMRect(0, BASELINE, 0, 0);
    if (this.classList.contains('katex-strut')) {
      const height = parseFloat(style.height) * em;
      const depth = -(parseFloat(style.verticalAlign) || 0) * em;
      return new DOMRect(0, BASELINE + depth - height, 0, height);
    }
    if (this.classList.contains('katex-base') || this.classList.contains('katex-tag')) {
      return new DOMRect(0, BASELINE - 100, (this.textContent ?? '').replace(/​/g, '').length * 60, 180);
    }
    return new DOMRect(0, 320, parseFloat(style.width) || 1000, 180);
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    if (!element.closest('.equation')) return computed(element, pseudo);
    const math = element.closest('.mathnormal') !== null;
    const bold = element.closest('.mathbf') !== null;
    const color = element.closest('[style*="transparent"]') ? 'rgba(0, 0, 0, 0)' : 'rgb(0, 0, 0)';
    return { fontFamily: `${math ? 'Equation_Math' : 'Equation_Main'}, serif`, fontWeight: bold ? '700' : '400', fontStyle: math ? 'italic' : 'normal', color } as CSSStyleDeclaration;
  });
}

let added: string[] = [];
let modules: typeof import('./equationPicture');

beforeEach(async () => {
  added = [];
  vi.stubGlobal('FontFace', class {
    constructor(readonly family: string, readonly source: string, readonly descriptors: { weight: string; style: string }) {}
    load() {
      return Promise.resolve(this);
    }
  });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { add: (face: { family: string; descriptors: { weight: string; style: string } }) => added.push(`${face.family} ${face.descriptors.weight} ${face.descriptors.style}`) },
  });
  fakeLayout();
  vi.resetModules();
  // The module's own copy of the font loader reads the files from disk, as the test setup's does.
  const loader = await import('../fonts/fontLoader');
  loader.setFontBytesSource(async (url) => {
    const bytes = readFileSync(path.join(process.cwd(), url));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  });
  modules = await import('./equationPicture');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'fonts');
  document.body.replaceChildren();
});

const svgOf = (src: string): string => decodeURIComponent(src.slice(src.indexOf(',') + 1));

describe('KaTeX’s stylesheet', () => {
  it('splits into its rules and its fonts, under names of our own', () => {
    const { rules, faces } = modules.readStylesheet(SHEET);
    expect(faces.length).toBe(20);
    expect(faces.every((face) => face.family.startsWith('Equation_') && face.url.endsWith('.woff2'))).toBe(true);
    expect(rules).not.toContain('@font-face');
    expect(rules).not.toContain('KaTeX_');
    expect(rules).toContain('Equation_Math');
  });

  it('reads the forms a build writes: quotes, no spaces, and a small font as a data URL', () => {
    const css =
      '@font-face{font-family:"KaTeX_Main";font-style:italic;font-weight:700;src:url("/assets/KaTeX_Main-BoldItalic-x1.woff2")format("woff2"),url(/assets/a.ttf)format("truetype")}' +
      '@font-face{font-family:KaTeX_Size3;font-style:normal;font-weight:400;src:url(data:font/woff2;base64,d09GMg==)format("woff2"),url(/assets/b.woff)format("woff")}.a{color:red}';
    expect(modules.readStylesheet(css)).toEqual({
      rules: '.a{color:red}',
      faces: [
        { family: 'Equation_Main', weight: '700', style: 'italic', url: '/assets/KaTeX_Main-BoldItalic-x1.woff2' },
        { family: 'Equation_Size3', weight: '400', style: 'normal', url: 'data:font/woff2;base64,d09GMg==' },
      ],
    });
  });

  it('finds the face text is drawn in as a browser does: the slant before the weight', () => {
    const { faces } = modules.readStylesheet(SHEET);
    const file = (fontFamily: string, fontWeight: string, fontStyle: string) =>
      modules.faceFor(faces, { fontFamily, fontWeight, fontStyle })?.url.replace(/^.*\/|\.woff2$/g, '');
    expect(file('Equation_Main, "Times New Roman", serif', '400', 'normal')).toBe('KaTeX_Main-Regular');
    expect(file('"Equation_Main"', '700', 'italic')).toBe('KaTeX_Main-BoldItalic');
    // There's no bold italic of this one: the browser slants before it thickens.
    expect(file('Equation_SansSerif', '700', 'italic')).toBe('KaTeX_SansSerif-Italic');
    expect(file('Equation_Size4', 'bold', 'normal')).toBe('KaTeX_Size4-Regular');
    expect(file('serif', '400', 'normal')).toBeUndefined();
  });
});

describe('a formula in a shared document', () => {
  it('can’t link, load or mark up anything: such a command shows as its name, in red', async () => {
    const { default: katex } = await import('katex');
    for (const latex of ['\\href{javascript:alert(1)}{x}', '\\url{https://example.com}', '\\includegraphics{https://example.com/x.png}', '\\htmlClass{a}{x}', '\\htmlId{a}{x}', '\\htmlStyle{position: fixed}{x}', '\\htmlData{a=b}{x}']) {
      const html = katex.renderToString(latex, { ...modules.KATEX_SETTINGS, output: 'html' });
      expect(html, latex).toContain(modules.KATEX_SETTINGS.errorColor);
      expect(html, latex).not.toMatch(/<a |<img |href=|src=| id=|data-|fixed/);
    }
  });
});

describe('setting an equation', () => {
  it('measures it from KaTeX’s own struts, in ems', async () => {
    const set = (await modules.setEquation('\\frac{a}{b}', false))!;
    // A fraction in a line: 1.04em tall, 0.345em of it below the baseline, at KaTeX's 1.21em.
    expect(set.ascent).toBeCloseTo((1.0404 - 0.345) * 1.21, 2);
    expect(set.depth).toBeCloseTo(0.345 * 1.21, 2);
    expect(set.width).toBeCloseTo((2 * 60) / PX, 5);
  });

  it('is null when KaTeX can’t read it, and draws what it can when only a word is wrong', async () => {
    expect(await modules.setEquation('\\frac{a', false)).toBeNull();
    expect((await modules.setEquation('\\nonsense x', false))!.html).toContain('#cc0000');
  });

  it('loads only the fonts it uses, once each', async () => {
    await modules.setEquation('x', false);
    expect(added).toEqual(['Equation_Math 400 italic']);
    await modules.setEquation('x + 1', false);
    await modules.setEquation('y + 2', true);
    expect(added).toEqual(['Equation_Math 400 italic', 'Equation_Main 400 normal']);
  });

  it('gives a numbered equation room on both sides, so it stays centred', async () => {
    const bare = (await modules.setEquation('x', true))!;
    const numbered = (await modules.setEquation('x \\tag{7}', true))!;
    // `(7)` is three characters, and there are two ems between.
    expect(numbered.width).toBeCloseTo(bare.width + 2 * ((3 * 60) / PX + 2), 5);
  });

  it('counts the rows KaTeX numbers by itself', async () => {
    expect((await modules.setEquation('\\begin{align}a&=b\\\\c&=d\\end{align}', true))!.numbers).toBe(2);
    expect((await modules.setEquation('\\begin{align*}a&=b\\end{align*}', true))!.numbers).toBe(0);
  });

  it('sets the same equation once, and leaves nothing on the page', async () => {
    const [one, two] = await Promise.all([modules.setEquation('x', true), modules.setEquation('x', true)]);
    expect(one).toBe(two);
    const stage = document.querySelector('[aria-hidden="true"]')!.shadowRoot!;
    expect(stage.querySelectorAll('.equation').length).toBe(0);
    expect(modules.knownSize('x', true)).toBe(one);
    expect(modules.knownSize('x', false), 'an equation in a line is another').toBeUndefined();
  });

  it('has no other on the page while it looks at one, however many are asked for at once', async () => {
    const onPage = { style: new Set<number>(), size: new Set<number>() };
    const count = (element: Element) => (element.getRootNode() as ShadowRoot).querySelectorAll('.equation').length;
    const styleOf = window.getComputedStyle;
    vi.stubGlobal('getComputedStyle', (element: Element) => (onPage.style.add(count(element)), styleOf(element)));
    const measured = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    const size = measured.getMockImplementation()!;
    measured.mockImplementation(function (this: Element) {
      onPage.size.add(count(this));
      return size.call(this);
    });
    const sets = await Promise.all(Array.from({ length: 20 }, (_, i) => modules.setEquation(`x_{${i}}`, false)));
    expect(sets.every((set) => set!.width > 0)).toBe(true);
    expect([[...onPage.style], [...onPage.size]]).toEqual([[1], [1]]);
  });

  it('rejects when a font can’t be loaded, and tries again the next time', async () => {
    const loader = await import('../fonts/fontLoader');
    loader.setFontBytesSource(() => Promise.reject(new Error('offline')));
    await expect(modules.setEquation('x', false)).rejects.toThrow('offline');
    loader.setFontBytesSource(async () => new ArrayBuffer(8));
    expect(await modules.setEquation('x', false)).not.toBeNull();
  });

  it('tries again after KaTeX itself couldn’t be loaded', async () => {
    vi.doMock('katex', () => {
      throw new Error('offline');
    });
    await expect(modules.setEquation('x', false)).rejects.toThrow();
    vi.doUnmock('katex');
    expect((await modules.setEquation('x', false))!.width).toBeGreaterThan(0);
  });

  it('is null when KaTeX fails on it, and rejects where nothing is laid out', async () => {
    const katex = (await import('katex')).default;
    vi.spyOn(katex, 'renderToString').mockImplementationOnce(() => {
      throw new TypeError('KaTeX gave up');
    });
    expect(await modules.setEquation('x', false)).toBeNull();
    vi.restoreAllMocks();
    await expect(modules.setEquation('y', false)).rejects.toThrow('no layout');
    expect(document.querySelector('[aria-hidden="true"]')!.shadowRoot!.querySelector('.equation')).toBeNull();
  });

  it('is forgotten when two thousand others have been asked for since', async () => {
    const katex = (await import('katex')).default;
    // Unreadable ones are remembered too, and need no layout: two thousand of those are quick.
    const render = vi.spyOn(katex, 'renderToString').mockReturnValue('');
    const ask = (from: number, to: number) => Promise.all(Array.from({ length: to - from }, (_, i) => modules.setEquation(`x_{${from + i}}`, false)));
    await ask(0, 2000);
    await ask(0, 1);
    expect(render).toHaveBeenCalledTimes(2000);
    await ask(2000, 2001);
    // The first was asked for again since, so the second goes.
    await ask(0, 1);
    expect(render).toHaveBeenCalledTimes(2001);
    await ask(1, 2);
    expect(render).toHaveBeenCalledTimes(2002);
  });

  it('gives up on a load that hangs, after a while', async () => {
    const loader = await import('../fonts/fontLoader');
    await modules.setEquation('1', false);
    loader.setFontBytesSource(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const hung = modules.setEquation('x', false);
      const settled = expect(hung).rejects.toThrow('too long');
      await vi.advanceTimersByTimeAsync(5000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the picture', () => {
  it('needs nothing from outside: a data URL holding its styles and only the fonts it uses', async () => {
    const set = (await modules.setEquation('E = mc^2', true))!;
    const { src } = modules.pictureSource(set, '#123456');
    expect(src.startsWith('data:image/svg+xml')).toBe(true);
    expect(modules.isEquationSource(src)).toBe(true);
    const svg = svgOf(src);
    expect(svg.match(/@font-face/g)?.length).toBe(2);
    expect(svg).toContain('font-family:Equation_Main;');
    expect(svg).toContain('font-family:Equation_Math;');
    const urls = [...svg.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]!.slice(0, 17));
    expect(urls).toEqual(['data:font/woff2;b', 'data:font/woff2;b']);
    expect(svg).toContain('.katex-base');
    expect(svg).toContain('color: rgb(18, 52, 86)');
  });

  it('is well-formed for every kind of source', async () => {
    for (const latex of ['a < b & c', '\\text{"quoted" <tag> & \'more\'}', '\\sqrt{x}', '\\nonsense', '\\text{é 中 😀}', '\\begin{align}a&=b\\end{align}']) {
      const set = await modules.setEquation(latex, true);
      if (!set) continue;
      const parsed = new DOMParser().parseFromString(svgOf(modules.pictureSource(set, 'red').src), 'image/svg+xml');
      expect(parsed.querySelector('parsererror'), latex).toBeNull();
      expect(parsed.querySelector('foreignObject .katex'), latex).not.toBeNull();
    }
    const set = { ...(await modules.setEquation('x', true))!, rules: '.a>b::before{content:"<&"}' };
    expect(new DOMParser().parseFromString(svgOf(modules.pictureSource(set, 'red').src), 'image/svg+xml').querySelector('parsererror')).toBeNull();
  });

  it('takes a colour as a colour, and no other style with it', async () => {
    const set = (await modules.setEquation('x', true))!;
    const svg = svgOf(modules.pictureSource(set, 'red;position:fixed;background:url(https://example.com/x)').src);
    expect(svg).not.toContain('example.com');
    expect(svg).not.toContain('position:fixed');
  });

  it('numbers its rows after the ones before it', async () => {
    const set = (await modules.setEquation('\\begin{align}a&=b\\end{align}', true))!;
    const reset = (src: string) => /counter-reset:\s*katexEqnNo (\d+)/.exec(svgOf(src))?.[1];
    expect(reset(modules.pictureSource(set, 'red').src)).toBe('0');
    expect(reset(modules.pictureSource(set, 'red', 4).src)).toBe('4');
  });

  it('is drawn with its baseline and left edge where they’re asked for', async () => {
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      set src(_: string) {
        queueMicrotask(() => this.onload?.());
      }
    });
    const set = (await modules.setEquation('\\frac{a}{b}', false))!;
    const picture = await modules.equationPicture(set, 'red');
    const drawImage = vi.fn();
    modules.drawPicture({ drawImage } as unknown as CanvasRenderingContext2D, picture, 100, 200, 10);
    const [image, x, y, width, height] = drawImage.mock.calls[0]! as [unknown, number, number, number, number];
    expect(image).toBe(picture.image);
    expect(x + set.aside * 10).toBeCloseTo(100, 5);
    expect(y + (set.over + set.ascent) * 10).toBeCloseTo(200, 5);
    // The picture is rounded up to whole pixels, never down.
    expect(width).toBeGreaterThanOrEqual((set.width + 2 * set.aside) * 10);
    expect(height).toBeGreaterThanOrEqual((set.ascent + set.depth + 2 * set.over) * 10);
    expect(width).toBeLessThan((set.width + 2 * set.aside) * 10 + 0.1);
  });
});

describe('loading a picture', () => {
  const texts = [{ x: 0.5, y: 0.5, width: 1, height: 1 }, { x: 3, y: 0.5, width: 1, height: 1 }];
  const plain = { src: 'data:image/svg+xml,x', texts, pictureWidth: 5, pictureHeight: 2, aside: 0.3, baseline: 1.3 };
  let source: typeof plain;
  /** The middles, in ems, of what the picture shows by now. */
  let shown: Array<[number, number]>;
  /** The canvases it was looked at on, the size each had then, and the pixels read from each. */
  let looks: Array<{ canvas: HTMLCanvasElement; width: number; height: number; read: number }>;

  beforeEach(() => {
    vi.useFakeTimers();
    source = plain;
    shown = [];
    looks = [];
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      set src(_: string) {
        queueMicrotask(() => this.onload?.());
      }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const look = { canvas: this, width: this.width, height: this.height, read: 0 };
      looks.push(look);
      return {
        drawImage: () => {},
        getImageData: (left: number, top: number, width: number, height: number) => {
          look.read += width * height;
          const data = new Uint8ClampedArray(width * height * 4);
          for (const [x, y] of shown) {
            const column = Math.floor((x / source.pictureWidth) * look.width) - left;
            const row = Math.floor((y / source.pictureHeight) * look.height) - top;
            if (column >= 0 && column < width && row >= 0 && row < height) data[(row * width + column) * 4 + 3] = 255;
          }
          return { data };
        },
      } as unknown as null;
    });
  });
  afterEach(() => vi.useRealTimers());

  /** Start loading, and say whether it's done. */
  function start() {
    const run = { done: false };
    void modules.loadPicture(source).then(() => (run.done = true));
    return run;
  }

  it('is done at once when all its text is there', async () => {
    shown = [[1, 1], [3.5, 1]];
    const run = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.done).toBe(true);
    expect(looks, '16 pixels to the em').toMatchObject([{ width: 80, height: 32 }]);
  });

  it('waits for text that isn’t: WebKit has it loaded before the fonts inside it', async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(30);
    expect(run.done).toBe(false);
    // A fraction's bar, or text in a font that came sooner, isn't all of it.
    shown = [[1, 1], [2.5, 1]];
    await vi.advanceTimersByTimeAsync(30);
    expect(run.done).toBe(false);
    shown = [[1, 1], [3.5, 1]];
    await vi.advanceTimersByTimeAsync(10);
    expect(run.done).toBe(true);
  });

  it('goes ahead after a second, whatever is there', async () => {
    const run = start();
    await vi.advanceTimersByTimeAsync(990);
    expect(run.done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(run.done).toBe(true);
  });

  for (const [pictureWidth, pictureHeight] of [[400, 400], [30_000, 2], [2, 30_000]] as const) {
    it(`looks at one ${pictureWidth} by ${pictureHeight} em on a canvas any browser can take, and finds its text`, async () => {
      // A piece of text in the first corner and one in the last.
      const first = { x: 0.1, y: 0.1, width: 1, height: 1 };
      const last = { x: pictureWidth - 1.1, y: pictureHeight - 1.1, width: 1, height: 1 };
      source = { ...plain, texts: [first, last], pictureWidth, pictureHeight };
      shown = [[0.6, 0.6]];
      const run = start();
      await vi.advanceTimersByTimeAsync(0);
      expect(run.done, 'the last piece is missing').toBe(false);
      shown.push([pictureWidth - 0.6, pictureHeight - 0.6]);
      await vi.advanceTimersByTimeAsync(10);
      expect(run.done).toBe(true);
      const { width, height } = looks[0]!;
      expect(Math.max(width, height)).toBeLessThanOrEqual(4097);
      expect(width * height).toBeLessThanOrEqual(1_010_000);
    });
  }

  it('reads only where the text is, and lets go of each canvas once it has looked', async () => {
    source = { ...plain, pictureWidth: 400, pictureHeight: 400 };
    start();
    await vi.advanceTimersByTimeAsync(30);
    expect(looks.length).toBeGreaterThan(1);
    for (const { canvas, read } of looks) {
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(read).toBeLessThan(100);
    }
  });

  it('doesn’t take what stands beside a text or below it for the text, at any scale', async () => {
    source = { ...plain, texts: [{ x: 0.1, y: 0.1, width: 1, height: 1 }], pictureWidth: 400, pictureHeight: 400 };
    shown = [[2.5, 0.6], [0.6, 2.5]];
    const run = start();
    await vi.advanceTimersByTimeAsync(30);
    expect(run.done).toBe(false);
    shown.push([0.6, 0.6]);
    await vi.advanceTimersByTimeAsync(10);
    expect(run.done).toBe(true);
  });
});

describe('where a picture has text', () => {
  /** Every piece of text half an em wide and one tall, from the first on. */
  const layTextOut = () => {
    let left = 0;
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect((left += PX) - PX, BASELINE - PX, PX / 2, PX));
  };

  it('is where the equation has it, from the picture’s corner, but for what shows nothing', async () => {
    layTextOut();
    const set = (await modules.setEquation('a\\phantom{b}c', false))!;
    expect(set.texts).toEqual([{ x: 0, y: -1, width: 0.5, height: 1 }, { x: 2, y: -1, width: 0.5, height: 1 }]);
    const { texts, aside, baseline } = modules.pictureSource(set, 'red');
    expect(texts[1]).toEqual({ x: 2 + aside, y: baseline - 1, width: 0.5, height: 1 });
  });

  it('moves with an equation that makes room for its number, and leaves the number out', async () => {
    layTextOut();
    const set = (await modules.setEquation('x \\tag{1}', true))!;
    expect(set.texts).toHaveLength(1);
    const at = (across: number) => modules.pictureSource(set, 'red', 0, across).texts[0]!.x - set.aside - set.texts[0]!.x;
    expect(at(set.width)).toBeCloseTo(0, 9);
    // In the middle of a wider picture; in a narrower one, as far to the left as it's narrower.
    expect(at(set.width + 4)).toBeCloseTo(2, 9);
    expect(at(set.width - 1)).toBeCloseTo(-1, 9);
  });
});
