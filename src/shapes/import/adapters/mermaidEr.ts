/**
 * Mermaid `erDiagram` import. Entities become ERD entities, their attributes
 * the entity's members (a primary key underlined, other keys kept with the
 * type); relationships become ERD connectors with crow's-foot ends, dashed when
 * non-identifying, labelled with the relationship. Laid out with the shared
 * layered layout. Lines it can't read are reported, never dropped silently.
 *
 * The entity definition comes with the result, so the import pipeline makes
 * sure the shape is registered.
 */
import { nanoid } from 'nanoid';
import type { ImportResult, ImportWarning } from '../ImportAdapter';
import { DEFAULT_CONNECTOR, type ERDCardinality, type Shape } from '../../Shape';
import { layoutGraph, type GraphDirection } from '../layoutGraph';
import { nearestEdgeAnchor, type AnchorBox } from '../connectorBinding';
import { Vec2 } from '../../../math/Vec2';
import { erdEntityShape } from '../../library/erdShapes';
import { createLibraryShapeHandler } from '../../library/LibraryShapeHandler';
import { fitEntityBox } from '../../library/erdEntityLayout';
import { measureFontText } from '../../label/fontMeasure';

interface ErMember {
  name: string;
  type: string;
  isPrimaryKey: boolean;
}

interface ErEntity {
  id: string;
  title: string;
  members: ErMember[];
}

interface ErRelation {
  from: string;
  to: string;
  fromEnd: ERDCardinality;
  toEnd: ERDCardinality;
  identifying: boolean;
  label?: string;
}

/** The crow's-foot end at a relationship's left entity, then at its right one. */
const LEFT_END: Record<string, ERDCardinality> = { '|o': 'zero-one', '||': 'one', '}o': 'zero-many', '}|': 'one-many' };
const RIGHT_END: Record<string, ERDCardinality> = { 'o|': 'zero-one', '||': 'one', 'o{': 'zero-many', '|{': 'one-many' };

const NAME = '[A-Za-z0-9_][A-Za-z0-9_-]*';
/** `A ||--o{ B : label` (`--` identifying, `..` not). */
const RELATION = new RegExp(`^(${NAME})\\s*(\\|o|\\|\\||\\}o|\\}\\|)(--|\\.\\.)(o\\||\\|\\||o\\{|\\|\\{)\\s*(${NAME})\\s*(?::\\s*(.*))?$`);
/** `NAME {`, or `NAME["Title"] {`. */
const ENTITY_OPEN = new RegExp(`^(${NAME})\\s*(?:\\[\\s*"?([^"\\]]*)"?\\s*\\])?\\s*\\{\\s*$`);
/** `type name`, then keys (`PK`, `FK`, `UK`, comma-separated) and a quoted comment. */
const ATTRIBUTE = /^(\S+)\s+(\S+)(?:\s+((?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*))?(?:\s+"[^"]*")?\s*$/i;

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, '$1').trim();

/** The ERD shapes' size for an entity: its title and every member in full. */
/** The entity's size: what it needs for its title and every member at the full font (DSK-300's fit). */
function sizeOf(e: ErEntity): { width: number; height: number } {
  const fit = fitEntityBox({ type: erdEntityShape.type, customProperties: { entityTitle: e.title, members: e.members } }, measureFontText)!;
  return { width: Math.max(140, fit.width), height: Math.max(60, fit.height) };
}

export function importMermaidEr(lines: string[]): ImportResult {
  const warnings: ImportWarning[] = [];
  const entities = new Map<string, ErEntity>();
  const relations: ErRelation[] = [];
  let direction: GraphDirection = 'TB';
  let unread = 0;

  const entity = (id: string): ErEntity => {
    let e = entities.get(id);
    if (!e) {
      e = { id, title: id, members: [] };
      entities.set(id, e);
    }
    return e;
  };

  let open: ErEntity | null = null;
  for (const line of lines.slice(1)) {
    if (open) {
      if (line === '}') {
        open = null;
        continue;
      }
      const a = ATTRIBUTE.exec(line);
      if (!a) {
        unread++;
        continue;
      }
      const keys = (a[3] ?? '').toUpperCase().split(',').map((k) => k.trim()).filter(Boolean);
      const others = keys.filter((k) => k !== 'PK');
      open.members.push({
        name: a[2]!,
        type: others.length > 0 ? `${a[1]} ${others.join(',')}` : a[1]!,
        isPrimaryKey: keys.includes('PK'),
      });
      continue;
    }
    const d = /^direction\s+(TB|TD|BT|LR|RL)\b/i.exec(line);
    if (d) {
      const t = d[1]!.toUpperCase();
      direction = t === 'TD' ? 'TB' : (t as GraphDirection);
      continue;
    }
    const r = RELATION.exec(line);
    if (r) {
      entity(r[1]!);
      entity(r[5]!);
      const label = r[6] !== undefined ? unquote(r[6]) : '';
      relations.push({
        from: r[1]!,
        to: r[5]!,
        fromEnd: LEFT_END[r[2]!]!,
        toEnd: RIGHT_END[r[4]!]!,
        identifying: r[3] === '--',
        ...(label ? { label } : {}),
      });
      continue;
    }
    const o = ENTITY_OPEN.exec(line);
    if (o) {
      open = entity(o[1]!);
      if (o[2]) open.title = o[2].trim();
      continue;
    }
    const bare = new RegExp(`^(${NAME})(?:\\s*\\[\\s*"?([^"\\]]*)"?\\s*\\])?$`).exec(line);
    if (bare) {
      const e = entity(bare[1]!);
      if (bare[2]) e.title = bare[2].trim();
      continue;
    }
    unread++;
  }

  if (unread > 0) {
    warnings.push({ kind: 'er-unread', detail: `${unread} line(s) of the ER diagram not understood`, count: unread });
  }
  if (entities.size === 0) {
    return { shapes: [], warnings: [...warnings, { kind: 'parse', detail: 'no entities found' }] };
  }

  const handler = createLibraryShapeHandler(erdEntityShape);

  const sizes = new Map(Array.from(entities.values()).map((e) => [e.id, sizeOf(e)]));
  const positions = layoutGraph(
    Array.from(entities.values()).map((e) => ({ id: e.id, ...sizes.get(e.id)! })),
    relations.map((r) => ({ from: r.from, to: r.to })),
    { direction },
  );

  const shapes: Shape[] = [];
  const ids = new Map<string, string>();
  for (const e of entities.values()) {
    const id = nanoid();
    ids.set(e.id, id);
    const pos = positions.get(e.id) ?? { x: 0, y: 0 };
    const made = handler.create(new Vec2(pos.x, pos.y), id);
    shapes.push({
      ...made,
      x: pos.x,
      y: pos.y,
      ...sizes.get(e.id)!,
      label: e.title,
      customProperties: { ...(made as { customProperties?: object }).customProperties, entityTitle: e.title, members: e.members },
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
      connectorType: 'erd',
      startCardinality: r.fromEnd,
      endCardinality: r.toEnd,
      // Crow's feet, not arrowheads: the styles are what's drawn.
      startArrow: false,
      endArrow: false,
      startArrowStyle: 'none',
      endArrowStyle: 'none',
      lineStyle: r.identifying ? 'solid' : 'dashed',
      startShapeId: ids.get(r.from)!,
      startAnchor: nearestEdgeAnchor(startBox, endPos),
      endShapeId: ids.get(r.to)!,
      endAnchor: nearestEdgeAnchor(endBox, startPos),
      routingMode: 'orthogonal',
      ...(r.label ? { label: r.label } : {}),
    } as Shape);
  }

  return { shapes, warnings, libraryDefs: [erdEntityShape] };
}
