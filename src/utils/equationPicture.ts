/**
 * An equation as a picture, for what can't show HTML: shape labels on the
 * canvas, and the PNG, SVG and PDF exports.
 *
 * The picture is an SVG holding KaTeX's own HTML, its stylesheet and the fonts
 * that equation uses. Nothing outside an SVG image reaches into it, so it
 * carries them all. It's a `data:` URL: once a canvas has drawn such a picture
 * from a `blob:` URL, Chromium and WebKit refuse to read that canvas back, and
 * nothing on it can be exported.
 *
 * It's set once, at `EM` pixels to the em, and scaled to the size it's shown at.
 * Its measurements are in ems, so they hold at any size. They're taken with the
 * very styles it's drawn with, out of the page's reach.
 *
 * KaTeX, its stylesheet and its fonts load the first time an equation needs
 * them. The service worker precaches them with the app.
 */

import { fontSet, loadFontBytes } from '../fonts/fontLoader';

/** KaTeX's settings wherever an equation shows: the writing, shape labels, exports. */
export const KATEX_SETTINGS = {
  // What KaTeX can't read shows as its source, in this red.
  throwOnError: false,
  errorColor: '#cc0000',
  trust: false,
  strict: false,
} as const;

/** How long an equation waits for KaTeX or a font before it's shown as its source. */
const LOAD_LIMIT_MS = 5000;

/**
 * CSS pixels to the em in a picture. A browser rounds a border down to a whole
 * pixel, and KaTeX draws fraction bars as borders 0.04em thick: at this size
 * that is 6 pixels, so nothing is lost.
 */
export const PICTURE_EM = 124;
const EM = PICTURE_EM;

/** The least room around an equation in its picture, in ems, for ink that leans out of its box, and past text that does. */
const ROOM = 0.3;
const SLACK = 0.1;

/** Between an equation and its number, in ems. */
const TAG_GAP = 2;

/** One of KaTeX's font files, as its stylesheet declares it. */
export interface EquationFace {
  family: string;
  weight: string;
  style: string;
  url: string;
}

/** An equation's size on its line, in ems of the text around it. */
export interface EquationSize {
  width: number;
  /** Above the baseline. */
  ascent: number;
  /** Below the baseline. */
  depth: number;
}

/** A piece of an equation's text, in ems. */
interface TextBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An equation set in type: its size, and what its picture is made of. */
export interface SetEquation extends EquationSize {
  /**
   * The room its number (`\tag`, or KaTeX's own) takes beside it, in ems, with
   * a gap; 0 without one. `width` has that room on both sides, which keeps the
   * equation centred.
   */
  tag: number;
  html: string;
  /** Room at each side, and above and below, for ink outside the equation's box. In ems. */
  aside: number;
  over: number;
  /** Where the equation starts in the box KaTeX's HTML makes, and that box's width. In ems. */
  left: number;
  baseline: number;
  box: number;
  /** How many rows KaTeX numbers by itself (`align`, `gather`). */
  numbers: number;
  /** Where its text is, its number's aside, from its left edge and its baseline. */
  texts: readonly TextBox[];
  rules: string;
  faces: ReadonlyArray<{ face: EquationFace; data: string }>;
}

/** An equation in its picture: the picture's own size, and the equation's left edge and baseline in it. In ems. */
export interface PictureFrame {
  pictureWidth: number;
  pictureHeight: number;
  aside: number;
  baseline: number;
}

/** A picture as a `data:` URL, and where in it the equation's text is. */
export interface PictureSource extends PictureFrame {
  src: string;
  texts: readonly TextBox[];
}

export interface EquationPicture extends EquationSize, PictureFrame {
  image: HTMLImageElement;
}

// ─── KaTeX's stylesheet ─────────────────────────────────────────────────────

/**
 * KaTeX's stylesheet as its rules and its fonts. The fonts get names of our
 * own, so that measuring never depends on whether the page's copies have
 * loaded (they come with the writing editor).
 */
export function readStylesheet(css: string): { rules: string; faces: EquationFace[] } {
  const own = (text: string) => text.replace(/KaTeX_/g, 'Equation_');
  const faces: EquationFace[] = [];
  const rules = css.replace(/@font-face\s*\{([^}]*)\}/g, (_, block: string) => {
    const value = (name: string) => new RegExp(`${name}\\s*:\\s*["']?([\\w-]+)`).exec(block)?.[1];
    const url = /url\(\s*["']?([^"')]+)["']?\s*\)\s*format\(\s*["']?woff2["']?\s*\)/.exec(block)?.[1];
    const family = value('font-family');
    if (url && family) faces.push({ family: own(family), weight: value('font-weight') ?? '400', style: value('font-style') ?? 'normal', url });
    return '';
  });
  return { rules: own(rules), faces };
}

/** The face text in `style` is drawn in, as a browser picks it: the slant first, then the weight. */
export function faceFor(
  faces: readonly EquationFace[],
  style: { fontFamily: string; fontWeight: string; fontStyle: string },
): EquationFace | undefined {
  const family = style.fontFamily.split(',')[0]!.trim().replace(/^["']|["']$/g, '');
  const bold = (weight: string) => weight === 'bold' || Number(weight) >= 600;
  const match = (face: EquationFace) =>
    (face.style === style.fontStyle ? 2 : 0) + (bold(face.weight) === bold(style.fontWeight) ? 1 : 0);
  return faces.filter((face) => face.family === family).sort((a, b) => match(b) - match(a))[0];
}

/** Ours, on top of KaTeX's: no style from outside, one line, no margins. */
const OWN_RULES =
  '.equation{all:initial;display:block;position:absolute;direction:ltr;text-align:left;white-space:nowrap;-webkit-text-size-adjust:none;text-size-adjust:none}' +
  '.equation .katex{text-rendering:geometricPrecision}' +
  '.equation .katex-display{margin:0}' +
  '.equation .equation-baseline{display:inline-block;width:0;height:0}' +
  // Firefox snaps lines to whole pixels, which takes the fraction bars out of a
  // picture drawn small. It doesn't snap what is turned, however little.
  '@supports (-moz-appearance:none){.equation{transform:rotate(.001deg)}}';

// ─── Loading ────────────────────────────────────────────────────────────────

interface Kit {
  katex: { renderToString(latex: string, options: object): string };
  rules: string;
  faces: EquationFace[];
}

let kit: Promise<Kit> | null = null;

function loadKit(): Promise<Kit> {
  if (!kit) {
    const loading = Promise.all([import('katex'), import('katex/dist/katex.min.css?inline')]).then(([katex, css]) => ({
      katex: katex.default,
      ...readStylesheet(css.default),
    }));
    kit = loading;
    // A failed load isn't kept: the next equation tries again.
    loading.catch(() => {
      kit = null;
    });
  }
  return kit;
}

const loadedFaces = new Map<EquationFace, Promise<string>>();

/** Load a font for measuring with. Its file comes back as a `data:` URL, for the pictures. */
function loadFace(face: EquationFace): Promise<string> {
  const known = loadedFaces.get(face);
  if (known) return known;
  const loading = (async () => {
    const fonts = fontSet();
    if (!fonts) throw new Error('No fonts can be loaded here');
    // A small file is already a `data:` URL in a build.
    const data = face.url.startsWith('data:') ? face.url : await dataUrlOf(await loadFontBytes(face.url));
    const { weight, style } = face;
    fonts.add(await new FontFace(face.family, `url(${data})`, { weight, style }).load());
    return data;
  })();
  loadedFaces.set(face, loading);
  loading.catch(() => loadedFaces.delete(face));
  return loading;
}

function dataUrlOf(bytes: ArrayBuffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('A font could not be read'));
    reader.readAsDataURL(new Blob([bytes], { type: 'font/woff2' }));
  });
}

/** KaTeX or a font didn't arrive in time. */
export class EquationTimeout extends Error {}

/** `promise`, or a rejection once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new EquationTimeout('An equation took too long to load')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// ─── Setting and measuring ──────────────────────────────────────────────────

let stage: ShadowRoot | null = null;

/** Where equations are measured: laid out but never seen, and out of reach of the page's own styles. */
function measuringRoot(rules: string): ShadowRoot {
  if (stage?.host.isConnected) return stage;
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;overflow:hidden;contain:strict;pointer-events:none';
  stage = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = OWN_RULES + rules;
  stage.append(style);
  document.body.append(host);
  return stage;
}

/**
 * What `look` sees of `box`, laid out. It's on the page for just that long:
 * with all of a document's equations there at once, each look would have the
 * browser lay out every one of them.
 */
function laidOut<T>(box: HTMLElement, rules: string, look: () => T): T {
  measuringRoot(rules).append(box);
  try {
    return look();
  } finally {
    box.remove();
  }
}

/** KaTeX's HTML for the picture's box. `numbered` rows were numbered before this equation's. */
function boxOf(html: string, numbered: number): HTMLElement {
  const box = document.createElement('div');
  box.className = 'equation';
  box.style.fontSize = `${EM}px`;
  // KaTeX numbers rows with a counter that its stylesheet starts on `body`.
  box.style.setProperty('counter-reset', `katexEqnNo ${numbered}`);
  box.innerHTML = html;
  return box;
}

/** More than a document is likely to hold: Paper Mode asks for all of them again after every edit. */
const SET_LIMIT = 2000;
/** What has been set, least recently asked for first. */
const setEquations = new Map<string, { promise: Promise<SetEquation | null>; set?: SetEquation | null }>();

const keyOf = (latex: string, display: boolean): string => `${display ? 'D' : 'I'}${latex}`;

/**
 * Set an equation in type and measure it: null when KaTeX can't read it at
 * all. Rejects when KaTeX or a font can't be loaded, and with an
 * `EquationTimeout` when one takes longer than `limitMs`.
 */
export function setEquation(latex: string, display: boolean, limitMs = LOAD_LIMIT_MS): Promise<SetEquation | null> {
  const key = keyOf(latex, display);
  const known = setEquations.get(key);
  if (known) {
    setEquations.delete(key);
    setEquations.set(key, known);
    return known.promise;
  }
  const entry: { promise: Promise<SetEquation | null>; set?: SetEquation | null } = { promise: compose(latex, display, limitMs) };
  setEquations.set(key, entry);
  entry.promise.then(
    (set) => {
      entry.set = set;
    },
    () => setEquations.delete(key),
  );
  if (setEquations.size > SET_LIMIT) setEquations.delete(setEquations.keys().next().value!);
  return entry.promise;
}

/** An equation's size if it has been set already, without asking for it. */
export function knownSize(latex: string, display: boolean): EquationSize | undefined {
  return setEquations.get(keyOf(latex, display))?.set ?? undefined;
}

async function compose(latex: string, display: boolean, limitMs: number): Promise<SetEquation | null> {
  const { katex, rules, faces } = await within(loadKit(), limitMs);
  let html: string;
  try {
    html = katex.renderToString(latex, { ...KATEX_SETTINGS, displayMode: display, output: 'html' });
  } catch {
    return null;
  }
  const box = boxOf(html, 0);
  const line = box.querySelector<HTMLElement>('.katex-html');
  if (!line) return null;
  // Its lower edge sits on the baseline. It stays in the picture, to keep the two alike.
  const mark = document.createElement('span');
  mark.className = 'equation-baseline';
  line.prepend(mark);
  const used = new Set<EquationFace>();
  laidOut(box, rules, () => {
    for (const element of drawnElements(box)) {
      const face = faceFor(faces, getComputedStyle(element));
      if (face) used.add(face);
    }
  });
  const loaded = await within(Promise.all([...used].map(async (face) => ({ face, data: await loadFace(face) }))), limitMs);
  return laidOut(box, rules, () => ({ html: box.innerHTML, rules, faces: loaded, ...measure(box, line, mark) }));
}

/** Text that draws nothing: the zero-width spaces KaTeX props its boxes with. */
const BLANK = /^[​\s]*$/;

function textNodes(box: Element): Text[] {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!BLANK.test(node.data)) found.push(node);
  }
  return found;
}

/** The elements whose own text shows, the numbers KaTeX's stylesheet writes included. */
function drawnElements(box: Element): Element[] {
  return [...textNodes(box).map((node) => node.parentElement!), ...box.querySelectorAll('.eqn-num')];
}

interface Edges {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function around(rects: Iterable<Edges>): Edges {
  const edges = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
  for (const rect of rects) {
    edges.left = Math.min(edges.left, rect.left);
    edges.right = Math.max(edges.right, rect.right);
    edges.top = Math.min(edges.top, rect.top);
    edges.bottom = Math.max(edges.bottom, rect.bottom);
  }
  return edges;
}

const rectOf = (element: Element): DOMRect => element.getBoundingClientRect();

/** Measure a laid-out equation, in ems. KaTeX gives each unbreakable piece a strut as tall and as deep as it is. */
function measure(box: HTMLElement, line: HTMLElement, mark: HTMLElement): Omit<SetEquation, 'html' | 'rules' | 'faces'> {
  // Even an empty equation has a line's height, where there is any layout.
  if (!(rectOf(box).height > 0)) throw new Error('There is no layout here to measure an equation with');
  const numbers = box.querySelectorAll('.eqn-num').length;
  const pieces = [...line.children].filter((child) => child.classList.contains('katex-base'));
  if (pieces.length === 0) return { width: 0, ascent: 0, depth: 0, tag: 0, aside: 0, over: 0, left: 0, baseline: 0, box: 0, numbers, texts: [] };

  // Its number sits at the box's right edge, whatever the box's width.
  const number = [...line.children].find((child) => child.classList.contains('katex-tag'));
  const tag = number ? rectOf(number).width + TAG_GAP * EM : 0;
  if (tag) {
    const { left, right } = around(pieces.map(rectOf));
    box.style.width = `${right - left + 2 * tag}px`;
  }
  const outer = rectOf(box);
  const { left, right } = tag ? outer : around(pieces.map(rectOf));
  const { top, bottom } = around([...line.querySelectorAll('.katex-strut')].map(rectOf));
  const baseline = rectOf(mark).bottom;

  const range = document.createRange();
  const texts = textNodes(box).map((node) => {
    range.selectNodeContents(node);
    return { element: node.parentElement!, rect: range.getBoundingClientRect() };
  });
  const ink = around(texts.map(({ rect }) => rect));
  return {
    width: (right - left) / EM,
    ascent: (baseline - top) / EM,
    depth: (bottom - baseline) / EM,
    tag: tag / EM,
    aside: Math.max(ROOM, SLACK + Math.max(left - ink.left, ink.right - right) / EM),
    over: Math.max(ROOM, SLACK + Math.max(top - ink.top, ink.bottom - bottom) / EM),
    left: (left - outer.left) / EM,
    baseline: (baseline - outer.top) / EM,
    box: outer.width / EM,
    numbers,
    texts: texts
      // `\phantom` takes room and shows nothing.
      .filter(({ element, rect }) => rect.width > 0 && !number?.contains(element) && !isTransparent(getComputedStyle(element).color))
      .map(({ rect }) => ({
        x: (rect.left - left) / EM,
        y: (rect.top - baseline) / EM,
        width: rect.width / EM,
        height: rect.height / EM,
      })),
  };
}

const isTransparent = (color: string): boolean => color === 'transparent' || /^rgba\(.*, 0\)$/.test(color);

// ─── The picture ────────────────────────────────────────────────────────────

const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * The picture of `set` in `color`, as a `data:` URL that needs nothing else.
 *
 * @param numbered the rows numbered before it
 * @param across the width to set a numbered equation in, in ems: its number
 *   goes at the right edge. Below `set.width` the equation moves aside for it.
 */
export function pictureSource(set: SetEquation, color: string, numbered = 0, across = set.width): PictureSource {
  const width = Math.max(1, Math.ceil((across + 2 * set.aside) * EM));
  const height = Math.max(1, Math.ceil((set.ascent + set.depth + 2 * set.over) * EM));
  const baseline = set.over + set.ascent;
  const box = boxOf(set.html, numbered);
  // Through the style object, which takes a colour and nothing else.
  box.style.color = color;
  box.style.left = `${(set.aside - set.left) * EM}px`;
  box.style.top = `${(baseline - set.baseline) * EM}px`;
  box.style.width = `${(set.box + across - set.width) * EM}px`;
  if (across < set.width) box.querySelector<HTMLElement>('.katex-html')!.style.paddingRight = `${(set.width - across) * EM}px`;
  const fonts = set.faces
    .map(({ face, data }) => `@font-face{font-family:${face.family};font-weight:${face.weight};font-style:${face.style};src:url(${data}) format("woff2")}`)
    .join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<style>${escapeXml(OWN_RULES + set.rules + fonts)}</style>` +
    `<foreignObject width="${width}" height="${height}">${new XMLSerializer().serializeToString(box)}</foreignObject></svg>`;
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  // A wider box keeps the equation in its middle; a narrower one takes the room from its left.
  const moved = set.aside + (across - set.width) / (across > set.width ? 2 : 1);
  const texts = set.texts.map((text) => ({ ...text, x: text.x + moved, y: text.y + baseline }));
  return { src, texts, pictureWidth: width / EM, pictureHeight: height / EM, aside: set.aside, baseline };
}

/** Pixels to the em when looking at a picture, how often to look, and for how long at most. */
const LOOK_EM = 16;
const LOOK_EVERY_MS = 10;
const LOOK_LIMIT_MS = 1000;
/** The largest canvas to look at one on, whatever size its formula asks for (`\rule{400em}{400em}`). */
const LOOK_SIDE = 4096;
const LOOK_PIXELS = 1_000_000;

/** Whether a loaded picture has ink wherever its equation has text. */
function hasItsText(image: HTMLImageElement, { texts, pictureWidth, pictureHeight }: PictureSource): boolean {
  const em = Math.min(LOOK_EM, LOOK_SIDE / Math.max(pictureWidth, pictureHeight), Math.sqrt(LOOK_PIXELS / (pictureWidth * pictureHeight)));
  const canvas = document.createElement('canvas');
  const width = (canvas.width = Math.ceil(pictureWidth * em));
  const height = (canvas.height = Math.ceil(pictureHeight * em));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return true;
  ctx.drawImage(image, 0, 0, width, height);
  const all = texts.every((text) => {
    const left = Math.max(0, Math.floor(text.x * em));
    const top = Math.max(0, Math.floor(text.y * em));
    const right = Math.min(width, Math.ceil((text.x + text.width) * em));
    const bottom = Math.min(height, Math.ceil((text.y + text.height) * em));
    if (right <= left || bottom <= top) return false;
    const { data } = ctx.getImageData(left, top, right - left, bottom - top);
    for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha]! > 0) return true;
    return false;
  });
  // Its memory goes now, not when the browser gets to it: a page may hold hundreds of equations.
  canvas.width = 0;
  canvas.height = 0;
  return all;
}

/**
 * Load a picture, ready to draw. WebKit says an SVG has loaded before the fonts
 * inside it have, and draws it without its text until then. Nothing says when,
 * so this looks: there must be ink wherever the equation has text.
 */
export async function loadPicture(source: PictureSource): Promise<HTMLImageElement> {
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('An equation could not be drawn'));
    image.src = source.src;
  });
  for (const from = Date.now(); !hasItsText(image, source) && Date.now() - from < LOOK_LIMIT_MS; ) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
  return image;
}

/** Whether an image's source is an equation's picture. */
export function isEquationSource(src: string): boolean {
  return src.startsWith('data:image/svg+xml') && src.includes('equation-baseline');
}

/** `set` as a picture ready to draw on a canvas. */
export async function equationPicture(set: SetEquation, color: string): Promise<EquationPicture> {
  const source = pictureSource(set, color);
  const image = await loadPicture(source);
  return { image, width: set.width, ascent: set.ascent, depth: set.depth, ...frameOf(source) };
}

/** A picture's frame alone, to keep without its source. */
export function frameOf({ pictureWidth, pictureHeight, aside, baseline }: PictureFrame): PictureFrame {
  return { pictureWidth, pictureHeight, aside, baseline };
}

/** Where a picture goes so that its equation's left edge is at `x` and its baseline at `y`, `em` units to the em. */
export function pictureBox(frame: PictureFrame, x: number, y: number, em: number): { x: number; y: number; width: number; height: number } {
  return {
    x: x - frame.aside * em,
    y: y - frame.baseline * em,
    width: frame.pictureWidth * em,
    height: frame.pictureHeight * em,
  };
}

/** Draw a picture with its equation's left edge at `x` and its baseline at `y`, `em` units to the em. */
export function drawPicture(ctx: CanvasRenderingContext2D, picture: EquationPicture, x: number, y: number, em: number): void {
  if (!(picture.width > 0)) return;
  const box = pictureBox(picture, x, y, em);
  ctx.drawImage(picture.image, box.x, box.y, box.width, box.height);
}
