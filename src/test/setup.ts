/**
 * Vitest global setup.
 *
 * jsdom does not implement `Path2D` (it's part of the canvas API, which jsdom
 * stubs out). Shape path builders construct `Path2D` instances in production,
 * so provide a minimal no-op stub for the test environment. Tests assert on the
 * canvas context's `fill(path)`/`stroke(path)` calls (mocked), not on the path
 * geometry itself, so a behaviorless stub is sufficient.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setFontBytesSource } from '../fonts/fontLoader';

type PathMethods = Record<string, (...args: number[]) => void>;

// jsdom does not implement `matchMedia`. Stores read it at module load
// (theme `prefers-color-scheme`, device adaptive hints), so provide a minimal
// always-"no-match" stub with the full MediaQueryList event surface.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

// jsdom does not implement `ResizeObserver`; Radix primitives (e.g. Slider)
// observe their elements. A no-op stub is sufficient for the test environment.
if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
}

if (typeof (globalThis as { Path2D?: unknown }).Path2D === 'undefined') {
  class Path2DStub implements PathMethods {
    [method: string]: (...args: number[]) => void;
    addPath() {}
    closePath() {}
    moveTo() {}
    lineTo() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
    arc() {}
    arcTo() {}
    ellipse() {}
    rect() {}
    roundRect() {}
  }
  (globalThis as { Path2D?: unknown }).Path2D = Path2DStub;
}

// jsdom has no layout: an element reports no client rects and an all-zero
// bounding box, but a Range has neither method. ProseMirror measures a text
// Range to scroll the selection into view, and Tiptap's `focus()` does that one
// animation frame later, so every command run through `chain().focus()` does
// it too. When that frame landed before a test destroyed its editor, it threw
// "target.getClientRects is not a function" as an unhandled error, and the run
// failed although every test passed. A Range now answers as an element does.
// `src/test/setup.test.ts` checks this.
if (typeof Range !== 'undefined') {
  if (typeof Range.prototype.getClientRects !== 'function') {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  }
  if (typeof Range.prototype.getBoundingClientRect !== 'function') {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
}

// The PDF exporter fetches its font files (DSK-246). Tests have no server, and
// a `?url` asset import is a path from the project root, so read it from disk.
setFontBytesSource(async (url) => {
  const bytes = await readFile(path.join(process.cwd(), url.replace(/^\//, '').replace(/\?.*$/, '')));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
});
