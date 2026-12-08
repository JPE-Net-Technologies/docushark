/**
 * Mermaid's flowchart node shapes, and the shapes drawn for them.
 *
 * A node names its shape with brackets (`A[(Orders)]`) or, since Mermaid 11,
 * by name (`A@{ shape: cyl, label: "Orders" }`).
 */

/** What a flowchart node can be drawn as. */
export type MerShape =
  | 'rectangle'
  | 'rounded'
  | 'ellipse'
  | 'terminator'
  | 'diamond'
  | 'data'
  | 'predefined-process'
  | 'cylinder'
  | 'queue'
  | 'preparation'
  | 'trapezoid'
  | 'trapezoid-top'
  | 'document'
  | 'manual-input'
  | 'cloud'
  | 'triangle';

/** The library shape behind a kind whose name isn't its own. */
export const LIBRARY_SHAPE: Partial<Record<MerShape, { type: string; customProperties: Record<string, unknown> }>> = {
  trapezoid: { type: 'trapezoid', customProperties: { wide: 'bottom' } },
  'trapezoid-top': { type: 'trapezoid', customProperties: { wide: 'top' } },
  triangle: { type: 'polygon', customProperties: { sides: 3 } },
};

/**
 * How much more room a label needs in a kind that isn't all label: factors of
 * the box the label alone would take, and pixels on top.
 */
export const LABEL_ROOM: Partial<Record<MerShape, { width?: number; height?: number; scaleWidth?: number; scaleHeight?: number }>> = {
  diamond: { width: 28, height: 16 },
  ellipse: { width: 12 },
  terminator: { width: 12 },
  cylinder: { scaleHeight: 1.7 }, // its label is between the rim and the bottom
  queue: { scaleWidth: 1.15, width: 24 },
  preparation: { scaleWidth: 1.3 },
  trapezoid: { width: 40 },
  'trapezoid-top': { width: 40 },
  document: { height: 16 }, // the wave
  'manual-input': { height: 16 }, // the slope
  cloud: { scaleWidth: 1.35, scaleHeight: 1.5 },
  triangle: { scaleWidth: 1.6, scaleHeight: 2 },
};

/** Bracket pairs. Where one opener has two closers, the nearer one is the node's. */
const NODE_BRACKETS: Array<{ open: string; close: string; shape: MerShape }> = [
  { open: '(((', close: ')))', shape: 'ellipse' }, // a double circle
  { open: '([', close: '])', shape: 'terminator' },
  { open: '[[', close: ']]', shape: 'predefined-process' },
  { open: '[(', close: ')]', shape: 'cylinder' },
  { open: '((', close: '))', shape: 'ellipse' },
  { open: '{{', close: '}}', shape: 'preparation' }, // a hexagon
  { open: '[/', close: '/]', shape: 'data' },
  { open: '[/', close: '\\]', shape: 'trapezoid' },
  { open: '[\\', close: '\\]', shape: 'data' },
  { open: '[\\', close: '/]', shape: 'trapezoid-top' },
  { open: '{', close: '}', shape: 'diamond' },
  { open: '[', close: ']', shape: 'rectangle' },
  { open: '(', close: ')', shape: 'rounded' },
  { open: '>', close: ']', shape: 'rectangle' }, // a flag, which there's no shape for
];

export interface BracketMatch {
  shape: MerShape;
  /** The text between the brackets, as written. */
  inner: string;
  /** Just past the closing bracket. */
  end: number;
}

/** The bracketed shape at `line[at]`: the longest opener there, up to its nearest closer. */
export function matchBrackets(line: string, at: number): BracketMatch | null {
  const openers = [...new Set(NODE_BRACKETS.map((b) => b.open))]
    .filter((open) => line.startsWith(open, at))
    .sort((a, b) => b.length - a.length);
  for (const open of openers) {
    const from = at + open.length;
    const nearest = NODE_BRACKETS.filter((b) => b.open === open)
      .map((b) => ({ ...b, index: line.indexOf(b.close, from) }))
      .filter((b) => b.index !== -1)
      .sort((a, b) => a.index - b.index)[0];
    if (!nearest) continue;
    const inner = line.slice(from, nearest.index);
    // `[/api/users] --> B[/Sort\]`: a label that only starts with a slash. Its
    // pair would be found in the next node, past the `]` that ends this one.
    const overshot = /^\[[/\\]$/.test(open) && /\]\s*[<ox]?[-.=]{2,}/.test(inner.replace(/"[^"]*"/g, ''));
    if (!overshot) return { shape: nearest.shape, inner, end: nearest.index + nearest.close.length };
  }
  return null;
}

/** Mermaid's names for shapes, short and long, by what they're drawn as. One not here is a box. */
const NAMES: Partial<Record<MerShape, string>> = {
  rounded: 'rounded event',
  terminator: 'stadium pill terminal',
  'predefined-process': 'fr-rect subprocess subproc framed-rectangle subroutine',
  cylinder: 'cyl cylinder database db lin-cyl disk lined-cylinder',
  queue: 'das h-cyl horizontal-cylinder',
  ellipse: 'circle circ dbl-circ double-circle sm-circ small-circle start fr-circ framed-circle stop f-circ filled-circle junction',
  diamond: 'diam diamond decision question',
  preparation: 'hex hexagon prepare',
  data: 'lean-r lean-right in-out lean-l lean-left out-in',
  trapezoid: 'trap-b priority trapezoid trapezoid-bottom',
  'trapezoid-top': 'trap-t manual inv-trapezoid trapezoid-top',
  document: 'doc document docs documents st-doc stacked-document lin-doc lined-document tag-doc tagged-document',
  'manual-input': 'sl-rect manual-input sloped-rectangle',
  cloud: 'cloud',
  triangle: 'tri triangle extract flip-tri flipped-triangle manual-file',
};
const BY_NAME = new Map(
  Object.entries(NAMES).flatMap(([shape, names]) => names.split(' ').map((name) => [name, shape as MerShape] as const)),
);

/** The named form at `line[at]`: `@{ shape: cyl, label: "Orders" }`. Neither part is required. */
export function matchNamed(line: string, at: number): { shape?: MerShape; label?: string; end: number } | null {
  const block = /^@\{((?:"[^"]*"|[^"}])*)\}/.exec(line.slice(at));
  if (!block) return null;
  const part = (key: string) => {
    const found = new RegExp(`(?:^|,)\\s*${key}:\\s*(?:"([^"]*)"|'(.*?)'(?=\\s*(?:,|$))|([^,"]+))`).exec(block[1]!);
    return found && (found[1] ?? found[2]?.replace(/''/g, "'") ?? found[3]!).trim();
  };
  const name = part('shape');
  const label = part('label');
  return {
    ...(name !== null ? { shape: BY_NAME.get(name.toLowerCase()) ?? 'rectangle' } : {}),
    ...(label !== null ? { label } : {}),
    end: at + block[0].length,
  };
}
