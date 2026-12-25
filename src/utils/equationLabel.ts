/**
 * Equations on shapes: the pictures their labels are drawn with.
 *
 * A canvas draws at once, and a picture takes a moment to make. So a label asks
 * for its picture as it's drawn and shows its source until it's there; then
 * `onEquationReady` has the canvas drawn again. An export draws only once, so
 * it waits for its equations as it does for icons (`drawnImages.ts`).
 */

import { drawingWaits, imagesAwaited, noteMissingImage } from './drawnImages';
import { equationPicture, setEquation, type EquationPicture } from './equationPicture';

/** A label's equation in one colour, as far as it has come. */
export interface LabelEquation {
  /**
   * `unreadable`: KaTeX can't read it, and shows its source in red.
   * `failed`: KaTeX or a font couldn't be loaded, so its source stands in.
   */
  readonly state: 'loading' | 'ready' | 'unreadable' | 'failed';
  /** What to draw. While this colour's is being made, another colour's of the same equation. */
  readonly picture: EquationPicture | null;
}

interface Entry {
  latex: string;
  state: LabelEquation['state'];
  picture: EquationPicture | null;
  /** The last drawing that used it, and the last of the canvas that did. */
  usedIn: number;
  onCanvas: number;
}

/** A picture takes the browser about a megabyte. */
const MAX_PICTURES = 100;

/** How long a label stays as its source before KaTeX is tried again. */
const RETRY_MS = 30_000;

/** By colour and LaTeX, least recently drawn first. */
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

/** Subscribe to equations becoming ready to draw. Returns the unsubscribe. */
export function onEquationReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function redraw(): void {
  for (const listener of listeners) listener();
}

/**
 * A drawing is everything asked for in one go: a frame of the canvas, or an
 * export. Past the bound, a picture goes only if the last drawing didn't use
 * it, nor the last of the canvas: the next would ask for one it did use all
 * over again. A diagram in the writing is drawn beside the canvas at each edit.
 */
let drawing = 0;
let ofCanvas = 0;
let underway = false;

function noteDrawing(): void {
  if (underway) return;
  underway = true;
  drawing++;
  if (!drawingWaits()) ofCanvas = drawing;
  queueMicrotask(() => {
    underway = false;
    // The canvas, drawn as each arrives, mustn't drop the rest of an export's.
    if (imagesAwaited()) return;
    for (const [key, entry] of entries) {
      if (entries.size <= MAX_PICTURES) break;
      if (entry.usedIn !== drawing && entry.onCanvas !== ofCanvas) entries.delete(key);
    }
  });
}

/**
 * How many pictures the canvas has made at a time. The browser sets and loads
 * each on the page's only thread, and answers a key or draws a frame only
 * between two of them: made all at once, a page of labels froze the app until
 * the last was done.
 */
const AT_ONCE = 8;
let making = 0;

/** Those waiting for their turn, in the order asked for, and what begins each. */
const queue = new Map<Entry, () => void>();

/** Begin it now, if it's still waiting for its turn. */
function begin(entry: Entry | undefined): void {
  const go = entry && queue.get(entry);
  if (!go) return;
  queue.delete(entry);
  go();
}

/** `make`, once fewer than `AT_ONCE` are at it. */
async function inTurn(entry: Entry, make: () => Promise<void>): Promise<void> {
  if (making >= AT_ONCE) await new Promise<void>((go) => queue.set(entry, go));
  making++;
  try {
    await make();
  } finally {
    making--;
    if (making < AT_ONCE) begin(queue.keys().next().value);
  }
}

function start(key: string, latex: string, color: string): Entry {
  const entry: Entry = { latex, state: 'loading', picture: null, usedIn: drawing, onCanvas: 0 };
  entries.set(key, entry);
  void inTurn(entry, async () => {
    // Let go of while it waited: nothing shows it any more.
    if (entries.get(key) !== entry) return;
    try {
      const set = await setEquation(latex, true);
      if (set) entry.picture = await equationPicture(set, color);
      entry.state = set ? 'ready' : 'unreadable';
    } catch (error) {
      console.warn('[equation] shown as its source:', latex, error);
      // Its source shows already. Forgotten after a while, it's asked for again.
      entry.state = 'failed';
      setTimeout(() => {
        if (entries.get(key) !== entry) return;
        entries.delete(key);
        redraw();
      }, RETRY_MS);
      return;
    }
    redraw();
  });
  return entry;
}

/** The equation `latex` in `color`, to draw now. Asks for its picture the first time. */
export function labelEquation(latex: string, color: string): LabelEquation {
  noteDrawing();
  const key = `${color}\n${latex}`;
  let entry = entries.get(key);
  // One that couldn't be loaded gets another try from an export.
  if (!entry || (entry.state === 'failed' && imagesAwaited())) entry = start(key, latex, color);
  // An export waits for its own, and only so long: they don't wait for their turn.
  if (drawingWaits()) begin(entry);
  entry.usedIn = drawing;
  if (!drawingWaits()) entry.onCanvas = drawing;
  entries.delete(key);
  entries.set(key, entry);
  if (entry.state === 'ready' || entry.state === 'unreadable') return entry;

  // Looked up each time: a failed one is forgotten after a while, and can then be asked for again.
  const state = () => entries.get(key)?.state;
  noteMissingImage({
    ready: () => state() !== 'loading' && state() !== 'failed',
    loading: () => state() === 'loading',
    equation: true,
  });
  if (entry.state === 'failed') return entry;
  // A new colour (a theme change, a colour picker): the old one until it's ready, not the source.
  const other = [...entries.values()].reverse().find((e) => e.latex === latex && e.picture);
  return { state: 'loading', picture: other?.picture ?? null };
}
