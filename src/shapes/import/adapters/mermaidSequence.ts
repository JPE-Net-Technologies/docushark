/**
 * Mermaid `sequenceDiagram` import. Participants and actors become lifelines
 * side by side; each message, note and fragment line takes the next row down,
 * so the diagram reads top to bottom as Mermaid draws it.
 *
 * - Messages become sequence connectors with Mermaid's arrow: `->>` a filled
 *   head, `-->>` a dashed reply, `-)` an open async head, `-x` a cross, `->`
 *   and `-->` none; a message to itself loops to the right.
 * - Each message end attaches at its row: to the lifeline (`lifelineAnchorAt`,
 *   an anchor named by its height) or, while that participant is active, to
 *   the edge of its activation bar (`activationAnchorAt`). Moving a lifeline
 *   takes its messages with it, and lengthening it moves none of them.
 * - `activate` / `deactivate` and the `+` / `-` shorthand become activation
 *   bars, nested ones shifted right.
 * - Notes become UML notes beside or over their participants.
 * - `loop`, `alt` / `else`, `opt`, `par` / `and`, `critical` / `option` and
 *   `break` become fragments around the participants they involve, with
 *   their operands' dividers between the messages they separate.
 * - `autonumber` numbers the messages.
 *
 * Boxes, `rect` highlights, created and destroyed participants, links and
 * anything else it can't read are reported, never dropped silently.
 */
import { nanoid } from 'nanoid';
import type { ImportResult, ImportWarning } from '../ImportAdapter';
import { DEFAULT_CONNECTOR, type Shape, type UMLSequenceMarker } from '../../Shape';
import { Vec2 } from '../../../math/Vec2';
import { createLibraryShapeHandler } from '../../library/LibraryShapeHandler';
import {
  activationAnchorAt,
  lifelineAnchorAt,
  seqActivationShape,
  seqFragmentShape,
  seqLifelineShape,
  type FragmentOperand,
  type FragmentType,
} from '../../library/sequenceDiagramShapes';
import { umlNoteShape } from '../../library/umlClassShapes';
import { measureFontText } from '../../label/fontMeasure';
import { canvasFont } from '../../../fonts/canvasFont';

/** Layout, in pixels. */
const HEADER_HEIGHT = 50;
const MIN_HEADER_WIDTH = 100;
const MIN_COLUMN = 160;
const ROW = 40;
/** The first row's distance below the header, and the line's length past the last row. */
const FIRST_ROW = 40;
const TAIL = 30;
/** A message to itself loops this far right and this far down. */
const SELF_WIDTH = 30;
const SELF_DROP = 20;
const ACTIVATION_WIDTH = 16;
/**
 * A message's label sits above its line, clear of it: the renderer breaks a
 * line behind its label's box (the 12px font plus 4px each way), so a label
 * nearer the line would cut a gap in it.
 */
const LABEL_ABOVE = 14;
const NOTE_GAP = 16;
const NOTE_LINE = 16;
const FRAGMENT_MARGIN = 24;
/** A fragment's top (and an operand's divider) sits this far above the row where it opens; its tab and guard take this much room. */
const FRAME_ABOVE = 14;
const FRAME_TAB = 24;
/** A fragment's bottom sits this far below its last row. */
const FRAME_BELOW = 26;

interface Participant {
  id: string;
  name: string;
  actor: boolean;
  index: number;
}

/** The arrows, longest first so that `-->>` isn't read as `-->`. */
const ARROWS: Array<{ token: string; dashed: boolean; end: UMLSequenceMarker; start?: UMLSequenceMarker }> = [
  { token: '<<-->>', dashed: true, end: 'sync', start: 'sync' },
  { token: '<<->>', dashed: false, end: 'sync', start: 'sync' },
  { token: '-->>', dashed: true, end: 'reply' },
  { token: '->>', dashed: false, end: 'sync' },
  { token: '--x', dashed: true, end: 'destroy' },
  { token: '-x', dashed: false, end: 'destroy' },
  { token: '--)', dashed: true, end: 'async' },
  { token: '-)', dashed: false, end: 'async' },
  { token: '-->', dashed: true, end: 'none' },
  { token: '->', dashed: false, end: 'none' },
];
const ARROW = ARROWS.map((a) => a.token.replace(/[()]/g, '\\$&')).join('|');
const MESSAGE = new RegExp(`^(.+?)\\s*(${ARROW})\\s*([+-]?)\\s*(.+?)\\s*:\\s*(.*)$`);
const MESSAGE_NO_TEXT = new RegExp(`^(.+?)\\s*(${ARROW})\\s*([+-]?)\\s*(.+?)\\s*$`);
const DECLARE = /^(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i;
const NOTE = /^note\s+(left of|right of|over)\s+([^:]+?)\s*:\s*(.*)$/i;
const OPEN = /^(loop|alt|opt|par|critical|break)\b\s*(.*)$/i;
const OPERAND = /^(else|and|option)\b\s*(.*)$/i;
const IGNORED = /^(?:autonumber\b.*|title\b.*|accTitle\s*:.*|accDescr\s*[:{].*)$/i;

type Row =
  | { kind: 'message'; from: string; to: string; arrow: (typeof ARROWS)[number]; text: string; activate: boolean; deactivate: boolean }
  | { kind: 'note'; where: 'left of' | 'right of' | 'over'; on: string[]; text: string; height: number };

/** An open block: a fragment (drawn) or a box or rect (reported). */
interface Block {
  kind: 'fragment' | 'other';
  type?: FragmentType;
  guard?: string;
  top: number;
  operands: FragmentOperand[];
  touches: Set<string>;
  depth: number;
}

const clean = (s: string) => s.trim().replace(/^"(.*)"$/, '$1').replace(/<br\s*\/?>/gi, '\n');

export function importMermaidSequence(lines: string[]): ImportResult {
  const warnings: ImportWarning[] = [];
  const participants = new Map<string, Participant>();
  const participant = (id: string, name?: string, actor = false): Participant => {
    let p = participants.get(id);
    if (!p) {
      p = { id, name: name ?? id, actor, index: participants.size };
      participants.set(id, p);
    } else if (name !== undefined) {
      p.name = name;
    }
    if (actor) p.actor = true;
    return p;
  };

  // First pass: what happens, row by row (offsets below the header).
  interface Placed { row: Row; y: number }
  const placed: Placed[] = [];
  interface ActivationSpan { on: string; top: number; bottom: number; level: number }
  const activations: ActivationSpan[] = [];
  const active = new Map<string, ActivationSpan[]>();
  const fragments: Array<Block & { bottom: number }> = [];
  const blocks: Block[] = [];
  let y = FIRST_ROW;
  /** The last message's or note's row: where an explicit `activate` takes effect. */
  let lastRow: number | null = null;
  /** Where the last row ends: a message to itself comes back lower, and a `deactivate` keeps its bar to there. */
  let lastRowEnd: number | null = null;
  let numbered = false;
  let boxes = 0;
  let rects = 0;
  let lifecycle = 0;
  let unread = 0;

  const activate = (id: string, at: number) => {
    const stack = active.get(id) ?? [];
    const span = { on: id, top: at, bottom: at, level: stack.length };
    stack.push(span);
    active.set(id, stack);
    activations.push(span);
  };
  const deactivate = (id: string, at: number) => {
    const span = active.get(id)?.pop();
    if (span) span.bottom = Math.max(at, span.top + ROW / 2);
  };
  const touch = (...ids: string[]) => {
    for (const b of blocks) for (const id of ids) b.touches.add(id);
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if (/^autonumber\b/i.test(line)) {
      numbered = true;
    } else if (IGNORED.test(line)) {
      // Titles and accessibility text aren't drawn on the canvas.
    } else if ((m = DECLARE.exec(line))) {
      const id = clean(m[2]!);
      participant(id, m[3] ? clean(m[3]) : undefined, m[1]!.toLowerCase() === 'actor');
    } else if ((m = /^create\s+(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line))) {
      participant(clean(m[2]!), m[3] ? clean(m[3]) : undefined, m[1]!.toLowerCase() === 'actor');
      lifecycle++;
    } else if (/^destroy\s+\S+/i.test(line)) {
      lifecycle++;
    } else if ((m = /^activate\s+(.+)$/i.exec(line))) {
      // As Mermaid draws it: from the message just before, which then ends on the bar.
      activate(participant(clean(m[1]!)).id, lastRow ?? y - ROW / 2);
    } else if ((m = /^deactivate\s+(.+)$/i.exec(line))) {
      deactivate(participant(clean(m[1]!)).id, lastRowEnd ?? y - ROW / 2);
    } else if ((m = NOTE.exec(line))) {
      const on = m[2]!.split(',').map((s) => participant(clean(s)).id);
      touch(...on);
      const text = clean(m[3]!);
      const height = Math.max(30, text.split('\n').length * NOTE_LINE + 12);
      // A tall note takes the room it needs, centred on its row.
      y += Math.max(0, height + 10 - ROW) / 2;
      placed.push({ row: { kind: 'note', where: m[1]!.toLowerCase() as 'left of' | 'right of' | 'over', on, text, height }, y });
      lastRow = y;
      lastRowEnd = y;
      y += ROW + Math.max(0, height + 10 - ROW) / 2;
    } else if ((m = OPEN.exec(line))) {
      const type = m[1]!.toLowerCase() as FragmentType;
      const guard = clean(m[2] ?? '');
      blocks.push({ kind: 'fragment', type, ...(guard ? { guard } : {}), top: y - FRAME_ABOVE, operands: [], touches: new Set(), depth: blocks.length });
      y += FRAME_TAB;
    } else if ((m = OPERAND.exec(line))) {
      const open = [...blocks].reverse().find((b) => b.kind === 'fragment');
      if (open) {
        const text = clean(m[2] ?? '');
        open.operands.push({ ...(text ? { condition: text } : { label: 'else' }), offset: y - FRAME_ABOVE - open.top });
        y += FRAME_TAB;
      } else {
        unread++;
      }
    } else if (/^box\b/i.test(line)) {
      blocks.push({ kind: 'other', top: y, operands: [], touches: new Set(), depth: blocks.length });
      boxes++;
    } else if (/^rect\b/i.test(line)) {
      blocks.push({ kind: 'other', top: y, operands: [], touches: new Set(), depth: blocks.length });
      rects++;
    } else if (/^end$/i.test(line)) {
      const b = blocks.pop();
      if (b?.kind === 'fragment') {
        fragments.push({ ...b, bottom: y - ROW + FRAME_BELOW });
        y += FRAME_BELOW - ROW + FRAME_ABOVE + 8;
      }
    } else if ((m = MESSAGE.exec(line) ?? MESSAGE_NO_TEXT.exec(line))) {
      const arrow = ARROWS.find((a) => a.token === m![2])!;
      const from = participant(clean(m[1]!)).id;
      const to = participant(clean(m[4]!)).id;
      const shorthand = m[3] ?? '';
      touch(from, to);
      placed.push({
        row: { kind: 'message', from, to, arrow, text: clean(m[5] ?? ''), activate: shorthand === '+', deactivate: shorthand === '-' },
        y,
      });
      // `+` activates the receiver from this message on; `-` deactivates the sender after it.
      const back = from === to ? y + SELF_DROP : y;
      if (shorthand === '+') activate(to, y);
      if (shorthand === '-') deactivate(from, back);
      lastRow = y;
      lastRowEnd = back;
      y += from === to ? ROW + SELF_DROP : ROW;
    } else if (/^(?:link|links|properties|details)\b/i.test(line)) {
      lifecycle++;
    } else {
      unread++;
    }
  }
  // Bars and fragments still open at the end close at the last row.
  for (const stack of active.values()) for (const span of stack) span.bottom = Math.max(y - ROW / 2, span.top + ROW / 2);
  while (blocks.length > 0) {
    const b = blocks.pop()!;
    if (b.kind === 'fragment') fragments.push({ ...b, bottom: y - ROW + FRAME_BELOW });
  }

  if (participants.size === 0) {
    return { shapes: [], warnings: [{ kind: 'parse', detail: 'no participants found' }] };
  }

  // Columns: wide enough for each header and for the messages between neighbours.
  const family = canvasFont();
  const ordered = [...participants.values()].sort((a, b) => a.index - b.index);
  const headerWidth = new Map(ordered.map((p) => [p.id, Math.max(MIN_HEADER_WIDTH, Math.ceil(measureFontText(p.name, `14px ${family}`) + 24))]));
  const gaps = ordered.slice(1).map((p, k) => Math.max(MIN_COLUMN, (headerWidth.get(ordered[k]!.id)! + headerWidth.get(p.id)!) / 2 + 40));
  for (const { row } of placed) {
    if (row.kind !== 'message' || !row.text) continue;
    const i = participants.get(row.from)!.index;
    const j = participants.get(row.to)!.index;
    const a = Math.min(i, j);
    if (Math.max(i, j) - a === 1) gaps[a] = Math.max(gaps[a]!, Math.ceil(measureFontText(row.text, `12px ${family}`)) + 40);
  }
  const xOf = new Map<string, number>();
  let x = 0;
  ordered.forEach((p, k) => {
    if (k > 0) x += gaps[k - 1]!;
    xOf.set(p.id, x);
  });

  const lineLength = y - ROW / 2 + TAIL;
  const headerTop = -HEADER_HEIGHT / 2;
  /** World y of an offset below the headers. */
  const atY = (offset: number) => headerTop + HEADER_HEIGHT + offset;

  const lifeline = createLibraryShapeHandler(seqLifelineShape);
  const activation = createLibraryShapeHandler(seqActivationShape);
  const fragment = createLibraryShapeHandler(seqFragmentShape);
  const note = createLibraryShapeHandler(umlNoteShape);
  const shapes: Shape[] = [];
  const ids = new Map<string, string>();

  // Fragments first, behind everything; outer ones wider than the ones inside.
  for (const f of fragments) {
    const on = f.touches.size > 0 ? [...f.touches] : ordered.map((p) => p.id);
    const xs = on.map((id) => xOf.get(id)!);
    const inset = f.depth * 10;
    const left = Math.min(...xs) - MIN_HEADER_WIDTH / 2 - FRAGMENT_MARGIN + inset;
    const right = Math.max(...xs) + MIN_HEADER_WIDTH / 2 + FRAGMENT_MARGIN - inset;
    const top = atY(f.top);
    const bottom = atY(f.bottom);
    const id = nanoid();
    const made = fragment.create(new Vec2((left + right) / 2, (top + bottom) / 2), id);
    shapes.push({
      ...made,
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      width: right - left,
      height: bottom - top,
      customProperties: {
        ...(made as { customProperties?: object }).customProperties,
        fragmentType: f.type,
        ...(f.guard ? { guardCondition: f.guard } : {}),
        operands: f.operands,
        showDividers: f.operands.length > 0,
      },
    } as Shape);
  }

  for (const p of ordered) {
    const id = nanoid();
    ids.set(p.id, id);
    const width = headerWidth.get(p.id)!;
    const made = lifeline.create(new Vec2(xOf.get(p.id)!, 0), id);
    shapes.push({
      ...made,
      x: xOf.get(p.id)!,
      y: 0,
      width,
      height: HEADER_HEIGHT,
      label: p.name,
      customProperties: {
        ...(made as { customProperties?: object }).customProperties,
        lifelineLength: lineLength,
        ...(p.actor ? { headType: 'actor' } : {}),
      },
    } as Shape);
  }

  // Activation bars, and which bar holds each participant at a given height.
  const bars: Array<ActivationSpan & { id: string; top: number }> = [];
  for (const span of activations) {
    const id = nanoid();
    const top = atY(span.top);
    const height = Math.max(ROW / 2, span.bottom - span.top);
    const made = activation.create(new Vec2(xOf.get(span.on)!, top + height / 2), id);
    shapes.push({
      ...made,
      x: xOf.get(span.on)!,
      y: top + height / 2,
      width: ACTIVATION_WIDTH,
      height,
      customProperties: { ...(made as { customProperties?: object }).customProperties, nestLevel: span.level },
    } as Shape);
    bars.push({ ...span, id, top: span.top });
  }
  /** The innermost activation bar participant `on` has at offset `at`, if any. */
  const barAt = (on: string, at: number) =>
    bars.filter((b) => b.on === on && b.top <= at && at <= b.bottom).sort((a, b) => b.level - a.level)[0];
  /** Where a message meets participant `on` at offset `at`, on `side`: its innermost bar there, or its lifeline. */
  const endAt = (on: string, at: number, side: 'left' | 'right', bar = barAt(on, at)) =>
    bar
      ? { shapeId: bar.id, anchor: activationAnchorAt(at - bar.top, side) }
      : { shapeId: ids.get(on)!, anchor: lifelineAnchorAt(at, side) };

  let number = 0;
  for (const { row, y: at } of placed) {
    if (row.kind === 'note') {
      const xs = row.on.map((id) => xOf.get(id)!);
      const textWidth = Math.max(...row.text.split('\n').map((l) => measureFontText(l, `12px ${family}`)));
      const width = Math.max(
        row.where === 'over' && xs.length > 1 ? Math.max(...xs) - Math.min(...xs) + 60 : 0,
        Math.ceil(textWidth) + 24,
        80,
      );
      const height = row.height;
      const cx =
        row.where === 'over'
          ? (Math.min(...xs) + Math.max(...xs)) / 2
          : row.where === 'right of'
            ? xs[0]! + NOTE_GAP + width / 2
            : xs[0]! - NOTE_GAP - width / 2;
      const id = nanoid();
      const made = note.create(new Vec2(cx, atY(at)), id);
      shapes.push({ ...made, x: cx, y: atY(at), width, height, label: row.text } as Shape);
      continue;
    }
    const self = row.from === row.to;
    const leftToRight = self || xOf.get(row.from)! <= xOf.get(row.to)!;
    const start = endAt(row.from, at, leftToRight ? 'right' : 'left');
    // A `+` message ends on the bar it starts. A message to itself comes back lower, to the
    // same bar: a bar runs on to where the last message's loop returns (`lastRowEnd`).
    const endOffset = self ? at + SELF_DROP : at;
    const end = endAt(row.to, endOffset, self ? 'right' : leftToRight ? 'left' : 'right');
    const fromX = xOf.get(row.from)!;
    const toX = xOf.get(row.to)!;
    number++;
    shapes.push({
      ...DEFAULT_CONNECTOR,
      id: nanoid(),
      type: 'connector',
      x: fromX,
      y: atY(at),
      x2: toX,
      y2: atY(endOffset),
      rotation: 0,
      opacity: 1,
      locked: false,
      visible: true,
      connectorType: 'uml-sequence',
      lineStyle: row.arrow.dashed ? 'dashed' : 'solid',
      startArrow: false,
      endArrow: false,
      startArrowStyle: 'none',
      endArrowStyle: 'none',
      startSequenceMarker: row.arrow.start ?? 'none',
      endSequenceMarker: row.arrow.end,
      startShapeId: start.shapeId,
      startAnchor: start.anchor,
      endShapeId: end.shapeId,
      endAnchor: end.anchor,
      routingMode: 'straight',
      ...(self ? { selfMessageWidth: SELF_WIDTH } : {}),
      ...(row.text
        ? {
            label: row.text,
            labelPosition: 0.5,
            // Above a message's line; beside a self-message's loop, its left edge just right of it.
            ...(self
              ? { labelOffsetX: Math.ceil(measureFontText(row.text, `12px ${family}`) / 2) + 8 }
              : { labelOffsetY: -LABEL_ABOVE }),
          }
        : {}),
      ...(numbered ? { messageNumber: String(number) } : {}),
    } as Shape);
  }

  if (boxes > 0) warnings.push({ kind: 'sequence-box', detail: `${boxes} participant box(es) not drawn`, count: boxes });
  if (rects > 0) warnings.push({ kind: 'sequence-rect', detail: `${rects} highlighted region(s) not drawn`, count: rects });
  if (lifecycle > 0) {
    warnings.push({
      kind: 'sequence-lifecycle',
      detail: `${lifecycle} created or destroyed participant(s) or link(s) drawn as plain lifelines or left out`,
      count: lifecycle,
    });
  }
  if (unread > 0) warnings.push({ kind: 'sequence-unread', detail: `${unread} line(s) not understood`, count: unread });

  return {
    shapes,
    warnings,
    libraryDefs: [seqLifelineShape, seqActivationShape, seqFragmentShape, umlNoteShape],
  };
}
