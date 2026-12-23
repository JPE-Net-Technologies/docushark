/**
 * Equations on shapes: the pictures their labels are drawn with.
 *
 * A canvas draws at once, and a picture takes a moment to make. So a label asks
 * for its picture as it's drawn and shows its source until it's there; then
 * `onEquationReady` has the canvas drawn again. An export draws only once, so it
 * waits first (`whenEquationsReady`).
 */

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
  /** Settles once it's no longer loading. */
  done: Promise<void>;
  /** The last drawing that used it. */
  usedIn: number;
}

/** A picture takes the browser about a megabyte. */
const MAX_PICTURES = 100;

/** How long a label stays as its source before KaTeX is tried again. */
const RETRY_MS = 30_000;

/** How long an export waits for its equations. */
const WAIT_MS = 5000;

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
 * it: the next would ask for one it did use all over again.
 */
let drawing = 0;
let underway = false;
/** Exports waiting for their equations, which other drawings mustn't drop. */
let waiting = 0;

function noteDrawing(): void {
  if (underway) return;
  underway = true;
  drawing++;
  queueMicrotask(() => {
    underway = false;
    if (waiting > 0) return;
    for (const [key, entry] of entries) {
      if (entries.size <= MAX_PICTURES) break;
      if (entry.usedIn !== drawing) entries.delete(key);
    }
  });
}

function start(key: string, latex: string, color: string): Entry {
  const entry: Entry = { latex, state: 'loading', picture: null, done: Promise.resolve(), usedIn: drawing };
  entry.done = (async () => {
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
  })();
  return entry;
}

/** What `whenEquationsReady` is collecting, while it draws. */
let asked: Set<Entry> | null = null;

/** The equation `latex` in `color`, to draw now. Asks for its picture the first time. */
export function labelEquation(latex: string, color: string): LabelEquation {
  noteDrawing();
  const key = `${color}\n${latex}`;
  let entry = entries.get(key);
  if (!entry) entry = start(key, latex, color);
  entry.usedIn = drawing;
  entries.delete(key);
  entries.set(key, entry);
  asked?.add(entry);
  if (entry.state !== 'loading') return entry;
  // A new colour (a theme change, a colour picker): the old one until it's ready, not the source.
  const other = [...entries.values()].reverse().find((e) => e.latex === latex && e.picture);
  return { state: 'loading', picture: other?.picture ?? null };
}

/**
 * Draw with `draw`, out of sight, until every equation it asks for is ready to
 * be drawn for good, or `limitMs` is up. Returns whether they all are; one that
 * isn't is drawn as its source.
 */
export async function whenEquationsReady(draw: () => void, limitMs = WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  // What couldn't be loaded before gets another try.
  for (const [key, entry] of entries) if (entry.state === 'failed') entries.delete(key);
  waiting++;
  try {
    for (;;) {
      const wanted = new Set<Entry>();
      asked = wanted;
      try {
        draw();
      } finally {
        asked = null;
      }
      const loading = [...wanted].filter((entry) => entry.state === 'loading');
      const left = deadline - Date.now();
      if (loading.length === 0 || left <= 0) {
        return [...wanted].every((entry) => entry.state === 'ready' || entry.state === 'unreadable');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      });
      await Promise.race([Promise.all(loading.map((entry) => entry.done)), limit]);
      clearTimeout(timer);
    }
  } finally {
    waiting--;
  }
}
