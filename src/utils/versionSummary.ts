/**
 * Version-history summary helpers (JP-185).
 *
 * Pure functions that reduce a document body (the JSON returned by the relay's
 * recovery-point content endpoint) to a lightweight, renderable summary, and
 * compare two summaries so the panel can show what restoring a version would
 * change relative to the current document. No DOM, no store access.
 */

import type { DiagramDocument } from '../types/Document';
import type { RelayRecoveryPoint } from '../api/relayClient';

export interface CanvasPageSummary {
  id: string;
  name: string;
  shapeCount: number;
}

export interface ProsePageSummary {
  id: string;
  name: string;
  wordCount: number;
}

export interface VersionSummary {
  canvasPages: CanvasPageSummary[];
  prosePages: ProsePageSummary[];
  totalShapes: number;
  totalWords: number;
}

/**
 * Tags that separate words: blocks, line breaks, images and rules. Any other
 * tag (bold, a link) sits inside a word as often as between words.
 */
const WORD_BREAKING_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'pre', 'br',
  'hr', 'img', 'tr', 'td', 'th', 'table', 'thead', 'tbody', 'tfoot', 'figure', 'figcaption',
  'section', 'article', 'header', 'footer', 'aside', 'dl', 'dt', 'dd', 'details', 'summary',
]);

/**
 * The inline nodes the editor counts as one gap with no words of its own: a
 * citation, a field, a file chip and a formula. The first three keep their
 * label as text in the HTML, for readers that don't know them.
 */
const INLINE_LEAF = /\sdata-(?:citation|field|file-ref|math-inline)(?=[\s=/>]|$)/i;

/**
 * A tag, a comment or a run of text. A tag's quoted attribute values are
 * passed over whole: some browsers leave a ">" unescaped in one (an inline
 * formula's source, a bibliography's cached HTML), which must not end the tag.
 */
const HTML_TOKEN = /<(\/?)([a-z][a-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|<!--[\s\S]*?-->|[^<]+|</gi;

/**
 * Word count of an HTML fragment, as the editor counts its text (DSK-273):
 * blocks and line breaks separate words, inline formatting doesn't ("<b>Word</b>s"
 * is one word, as on screen), and a citation, field, file chip or formula is a
 * gap, whatever label its HTML carries.
 */
export function countWordsInHtml(html: string): number {
  let text = '';
  /** Depth inside an inline leaf's span, whose text isn't words. */
  let inLeaf = 0;
  for (const [token, closing, rawName, attributes = ''] of html.matchAll(HTML_TOKEN)) {
    if (rawName === undefined) {
      if (inLeaf === 0 && !token.startsWith('<!--')) text += token;
      continue;
    }
    const name = rawName.toLowerCase();
    if (WORD_BREAKING_TAGS.has(name)) {
      // An inline node never holds a block, so a span left open ends here.
      inLeaf = 0;
      text += ' ';
    } else if (name === 'span' && inLeaf > 0) {
      inLeaf += closing ? -1 : 1;
    } else if (name === 'span' && !closing && INLINE_LEAF.test(attributes.replace(/"[^"]*"|'[^']*'/g, '""'))) {
      inLeaf = 1;
      text += ' ';
    }
  }
  const words = text.replace(/&nbsp;|&#160;|&#xa0;/gi, ' ').trim();
  return words === '' ? 0 : words.split(/\s+/).length;
}

/** What a page is called in a summary. The panel passes the names the tabs show (DSK-273). */
export type PageNamer = (kind: 'canvas' | 'prose', page: { name: string; content?: string }) => string;

const storedName: PageNamer = (_kind, page) => page.name;

/**
 * Reduce a document body to per-page counts, in page order. Shapes are the
 * page's top-level shapes, as the editor counts them (a group is one).
 */
export function summarizeDocument(doc: DiagramDocument, nameOf: PageNamer = storedName): VersionSummary {
  const canvasPages: CanvasPageSummary[] = [];
  for (const pageId of doc.pageOrder) {
    const page = doc.pages[pageId];
    if (!page) continue;
    canvasPages.push({
      id: page.id,
      name: nameOf('canvas', page),
      shapeCount: page.shapeOrder.length,
    });
  }

  const prosePages: ProsePageSummary[] = [];
  const rtp = doc.richTextPages;
  if (rtp) {
    for (const pageId of rtp.pageOrder) {
      const page = rtp.pages[pageId];
      if (!page) continue;
      prosePages.push({
        id: page.id,
        name: nameOf('prose', page),
        wordCount: countWordsInHtml(page.content),
      });
    }
  }

  return {
    canvasPages,
    prosePages,
    totalShapes: canvasPages.reduce((n, p) => n + p.shapeCount, 0),
    totalWords: prosePages.reduce((n, p) => n + p.wordCount, 0),
  };
}

export interface VersionDelta {
  /** Page names present in the version but not in the current document. */
  pagesOnlyInVersion: string[];
  /** Page names present in the current document but not in the version. */
  pagesOnlyInCurrent: string[];
  /** version.totalShapes − current.totalShapes */
  shapeDelta: number;
  /** version.totalWords − current.totalWords */
  wordDelta: number;
  /**
   * The same pages, each with the same count (DSK-273). Equal totals aren't
   * enough: words moved between pages leave the totals alone.
   */
  samePageCounts: boolean;
}

/**
 * Compare a version's summary against the current document's: what restoring
 * the version would add/remove. Pages are matched by id across both the canvas
 * and prose collections.
 */
export function diffVersionSummaries(
  current: VersionSummary,
  version: VersionSummary,
): VersionDelta {
  const collect = (s: VersionSummary) =>
    new Map<string, string>(
      [...s.canvasPages, ...s.prosePages].map((p) => [p.id, p.name]),
    );
  const currentPages = collect(current);
  const versionPages = collect(version);

  const pagesOnlyInVersion: string[] = [];
  for (const [id, name] of versionPages) {
    if (!currentPages.has(id)) pagesOnlyInVersion.push(name);
  }
  const pagesOnlyInCurrent: string[] = [];
  for (const [id, name] of currentPages) {
    if (!versionPages.has(id)) pagesOnlyInCurrent.push(name);
  }

  const counts = (s: VersionSummary) =>
    new Map<string, number>([
      ...s.canvasPages.map((p) => [`c:${p.id}`, p.shapeCount] as const),
      ...s.prosePages.map((p) => [`p:${p.id}`, p.wordCount] as const),
    ]);
  const now = counts(current);
  const then = counts(version);
  const samePageCounts = now.size === then.size && [...then].every(([key, n]) => now.get(key) === n);

  return {
    pagesOnlyInVersion,
    pagesOnlyInCurrent,
    shapeDelta: version.totalShapes - current.totalShapes,
    wordDelta: version.totalWords - current.totalWords,
    samePageCounts,
  };
}

export interface VersionDayGroup {
  /** "Today", "Yesterday", or a locale date string. */
  label: string;
  points: RelayRecoveryPoint[];
}

/** Start of the local day containing `ms`. */
function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Group recovery points (assumed newest-first, as the relay returns them) into
 * day buckets with friendly labels, preserving order.
 */
export function groupPointsByDay(
  points: RelayRecoveryPoint[],
  now: number = Date.now(),
): VersionDayGroup[] {
  const today = dayStart(now);
  const yesterday = dayStart(today - 1);
  const groups: VersionDayGroup[] = [];
  for (const point of points) {
    const start = dayStart(point.createdAt);
    const label =
      start === today
        ? 'Today'
        : start === yesterday
          ? 'Yesterday'
          : new Date(point.createdAt).toLocaleDateString(undefined, {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
            });
    const last = groups[groups.length - 1];
    if (last && last.label === label) {
      last.points.push(point);
    } else {
      groups.push({ label, points: [point] });
    }
  }
  return groups;
}
