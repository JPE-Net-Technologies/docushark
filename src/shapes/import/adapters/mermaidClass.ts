/**
 * Mermaid `classDiagram` import. Classes become UML classes: their attributes
 * and methods as members (visibility, static), a `<<stereotype>>` shown above
 * the name. Relationships become UML connectors with their markers
 * (inheritance and realization a hollow triangle, composition a filled
 * diamond, aggregation a hollow one, association and dependency an arrow),
 * dashed for `..`, labelled; a connector has one label, so multiplicities join
 * it ("contains (1 to many)"). Laid out with the shared layered layout. Lines
 * it can't read are reported, never dropped silently.
 */
import { nanoid } from 'nanoid';
import type { ImportResult, ImportWarning } from '../ImportAdapter';
import { DEFAULT_CONNECTOR, type Shape, type UMLClassMarker } from '../../Shape';
import { layoutGraph, type GraphDirection } from '../layoutGraph';
import { nearestEdgeAnchor, type AnchorBox } from '../connectorBinding';
import { Vec2 } from '../../../math/Vec2';
import { umlClassShape, type UMLClassMember } from '../../library/umlClassShapes';
import { createLibraryShapeHandler } from '../../library/LibraryShapeHandler';
import { classContentOf, fitClassBox } from '../../library/umlClassLayout';
import { measureFontText } from '../../label/fontMeasure';

interface MerClass {
  id: string;
  title: string;
  stereotype?: string;
  attributes: UMLClassMember[];
  methods: UMLClassMember[];
}

interface MerRelation {
  from: string;
  to: string;
  startMarker: UMLClassMarker;
  endMarker: UMLClassMarker;
  dashed: boolean;
  label?: string;
}

/** Relationship operators, longest first, and the markers at each end. */
const OPERATORS: Array<[string, UMLClassMarker, UMLClassMarker]> = [
  ['<|--', 'triangle', 'none'],
  ['<|..', 'triangle', 'none'],
  ['--|>', 'none', 'triangle'],
  ['..|>', 'none', 'triangle'],
  ['*--', 'diamond-filled', 'none'],
  ['--*', 'none', 'diamond-filled'],
  ['o--', 'diamond', 'none'],
  ['--o', 'none', 'diamond'],
  ['<--', 'arrow', 'none'],
  ['-->', 'none', 'arrow'],
  ['<..', 'arrow', 'none'],
  ['..>', 'none', 'arrow'],
  ['--', 'none', 'none'],
  ['..', 'none', 'none'],
];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NAME = '[A-Za-z0-9_]+';
const RELATION = new RegExp(
  `^(${NAME})(?:~[^~]*~)?\\s*(?:"([^"]*)")?\\s*(${OPERATORS.map(([op]) => escape(op)).join('|')})\\s*(?:"([^"]*)")?\\s*(${NAME})(?:~[^~]*~)?\\s*(?::\\s*(.*))?$`,
);
/** `class Name`, `class Name~T~`, `class Name["Label"]`, optionally opening a `{` block. */
const CLASS = new RegExp(`^class\\s+(${NAME})(?:~[^~]*~)?(?:\\s*\\[\\s*"?([^"\\]]*)"?\\s*\\])?\\s*(\\{)?\\s*$`);
const STEREOTYPE_LINE = new RegExp(`^<<\\s*([^>]+?)\\s*>>\\s*(${NAME})$`);
const MEMBER_LINE = new RegExp(`^(${NAME})\\s*:\\s*(.+)$`);

/** Mermaid's `~T~` generics, as `<T>`. */
const generics = (s: string) => s.replace(/~([^~]+)~/g, '<$1>');

/** One member line: a method if it has `(`, else an attribute (`Type name` or `name: Type`). */
function parseMember(raw: string): { member: UMLClassMember; method: boolean } | null {
  const text = generics(raw.trim());
  if (!text) return null;
  const visibility = /^[+\-#~]/.test(text) ? (text[0] as UMLClassMember['visibility']) : '+';
  const body = text.replace(/^[+\-#~]\s*/, '');
  const method = /^(.+?\([^)]*\))([$*])?\s*(.*)$/.exec(body);
  if (method) {
    return {
      member: { name: method[1]!.trim(), type: method[3]!.trim(), visibility, isStatic: method[2] === '$' },
      method: true,
    };
  }
  const isStatic = body.endsWith('$');
  const plain = body.replace(/[$*]$/, '').trim();
  const colon = /^(\S+)\s*:\s*(.+)$/.exec(plain);
  if (colon) return { member: { name: colon[1]!, type: colon[2]!.trim(), visibility, isStatic }, method: false };
  const parts = plain.split(/\s+/);
  const name = parts.pop()!;
  return { member: { name, type: parts.join(' '), visibility, isStatic }, method: false };
}

/**
 * The UML class's size: what the class box needs for its name and members
 * (DSK-300's layout), and never less than a new class from the palette.
 */
function sizeOf(c: MerClass): { width: number; height: number } {
  const content = classContentOf({
    type: umlClassShape.type,
    customProperties: {
      className: c.title,
      attributes: c.attributes,
      methods: c.methods,
      ...(c.stereotype ? { stereotype: c.stereotype } : {}),
    },
  })!;
  const fit = fitClassBox(content, measureFontText);
  return {
    width: Math.max(umlClassShape.metadata.defaultWidth ?? 0, fit.width),
    height: Math.max(umlClassShape.metadata.defaultHeight ?? 0, fit.height),
  };
}

export function importMermaidClass(lines: string[]): ImportResult {
  const warnings: ImportWarning[] = [];
  const classes = new Map<string, MerClass>();
  const relations: MerRelation[] = [];
  let direction: GraphDirection = 'TB';
  let unread = 0;
  let multiplicities = 0;

  const cls = (id: string): MerClass => {
    let c = classes.get(id);
    if (!c) {
      c = { id, title: id, attributes: [], methods: [] };
      classes.set(id, c);
    }
    return c;
  };
  const add = (c: MerClass, raw: string) => {
    const parsed = parseMember(raw);
    if (!parsed) return;
    (parsed.method ? c.methods : c.attributes).push(parsed.member);
  };

  let open: MerClass | null = null;
  for (const line of lines.slice(1)) {
    if (open) {
      if (line === '}') {
        open = null;
        continue;
      }
      const st = /^<<\s*([^>]+?)\s*>>$/.exec(line);
      if (st) open.stereotype = st[1]!;
      else add(open, line);
      continue;
    }
    const d = /^direction\s+(TB|TD|BT|LR|RL)\b/i.exec(line);
    if (d) {
      const t = d[1]!.toUpperCase();
      direction = t === 'TD' ? 'TB' : (t as GraphDirection);
      continue;
    }
    const c = CLASS.exec(line);
    if (c) {
      const declared = cls(c[1]!);
      if (c[2]) declared.title = c[2].trim();
      if (c[3]) open = declared;
      continue;
    }
    const r = RELATION.exec(line);
    if (r) {
      const [, from, fromMult, op, toMult, to, rawLabel] = r;
      cls(from!);
      cls(to!);
      const [, startMarker, endMarker] = OPERATORS.find(([o]) => o === op)!;
      const mult = fromMult || toMult ? (fromMult && toMult ? `${fromMult} to ${toMult}` : (fromMult || toMult)!) : '';
      if (mult) multiplicities++;
      const label = [rawLabel?.trim(), mult ? `(${mult})` : ''].filter(Boolean).join(' ');
      relations.push({ from: from!, to: to!, startMarker, endMarker, dashed: op!.includes('.'), ...(label ? { label } : {}) });
      continue;
    }
    const s = STEREOTYPE_LINE.exec(line);
    if (s) {
      cls(s[2]!).stereotype = s[1]!;
      continue;
    }
    const m = MEMBER_LINE.exec(line);
    if (m) {
      add(cls(m[1]!), m[2]!);
      continue;
    }
    unread++;
  }

  if (multiplicities > 0) {
    warnings.push({
      kind: 'class-multiplicity',
      detail: `${multiplicities} relationship multiplicit${multiplicities === 1 ? 'y' : 'ies'} shown in the edge label`,
      count: multiplicities,
      note: true,
    });
  }
  if (unread > 0) {
    warnings.push({ kind: 'class-unread', detail: `${unread} line(s) of the class diagram not understood`, count: unread });
  }
  if (classes.size === 0) {
    return { shapes: [], warnings: [...warnings, { kind: 'parse', detail: 'no classes found' }] };
  }

  const handler = createLibraryShapeHandler(umlClassShape);
  const sizes = new Map(Array.from(classes.values()).map((c) => [c.id, sizeOf(c)]));
  const positions = layoutGraph(
    Array.from(classes.values()).map((c) => ({ id: c.id, ...sizes.get(c.id)! })),
    relations.map((r) => ({ from: r.from, to: r.to })),
    { direction },
  );

  const shapes: Shape[] = [];
  const ids = new Map<string, string>();
  for (const c of classes.values()) {
    const id = nanoid();
    ids.set(c.id, id);
    const pos = positions.get(c.id) ?? { x: 0, y: 0 };
    const made = handler.create(new Vec2(pos.x, pos.y), id);
    shapes.push({
      ...made,
      x: pos.x,
      y: pos.y,
      ...sizes.get(c.id)!,
      label: c.title,
      customProperties: {
        ...(made as { customProperties?: object }).customProperties,
        className: c.title,
        attributes: c.attributes,
        methods: c.methods,
        ...(c.stereotype ? { stereotype: c.stereotype } : {}),
      },
    } as Shape);
  }

  for (const r of relations) {
    const startPos = positions.get(r.from)!;
    const endPos = positions.get(r.to)!;
    const startBox: AnchorBox = { cx: startPos.x, cy: startPos.y, ...sizes.get(r.from)! };
    const endBox: AnchorBox = { cx: endPos.x, cy: endPos.y, ...sizes.get(r.to)! };
    shapes.push({
      ...DEFAULT_CONNECTOR,
      id: nanoid(),
      type: 'connector',
      x: startPos.x,
      y: startPos.y,
      x2: endPos.x,
      y2: endPos.y,
      rotation: 0,
      opacity: 1,
      locked: false,
      visible: true,
      connectorType: 'uml-class',
      startUMLMarker: r.startMarker,
      endUMLMarker: r.endMarker,
      // UML markers, not arrowheads: the styles are what's drawn.
      startArrow: false,
      endArrow: false,
      startArrowStyle: 'none',
      endArrowStyle: 'none',
      lineStyle: r.dashed ? 'dashed' : 'solid',
      startShapeId: ids.get(r.from)!,
      startAnchor: nearestEdgeAnchor(startBox, endPos),
      endShapeId: ids.get(r.to)!,
      endAnchor: nearestEdgeAnchor(endBox, startPos),
      routingMode: 'orthogonal',
      ...(r.label ? { label: r.label } : {}),
    } as Shape);
  }

  return { shapes, warnings, libraryDefs: [umlClassShape] };
}
