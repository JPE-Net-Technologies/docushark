/**
 * Mermaid `erDiagram` import: entities become ERD entities with their
 * attributes as members, relationships ERD connectors with crow's-foot ends.
 * It used to be reported as not supported.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mermaidAdapter } from './mermaidAdapter';
import { entityMemberRows } from '../../library/erdShapes';
import type { ConnectorShape, LibraryShape, Shape } from '../../Shape';

const EXAMPLE = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-er.mermaid'), 'utf8');

interface Member {
  name: string;
  type: string;
  isPrimaryKey: boolean;
}

async function load(src: string) {
  const result = await mermaidAdapter.import(src);
  const entities = result.shapes.filter((s): s is LibraryShape => s.type === 'erd-entity');
  const connectors = result.shapes.filter((s): s is ConnectorShape => s.type === 'connector');
  const entity = (title: string) => entities.find((e) => e.label === title)!;
  const membersOf = (title: string) => (entity(title).customProperties as { members: Member[] }).members;
  const between = (a: string, b: string) =>
    connectors.find((c) => c.startShapeId === entity(a).id && c.endShapeId === entity(b).id)!;
  return { ...result, entities, connectors, entity, membersOf, between };
}

const box = (s: Shape) => {
  const r = s as LibraryShape;
  return { minX: r.x - r.width / 2, maxX: r.x + r.width / 2, minY: r.y - r.height / 2, maxY: r.y + r.height / 2 };
};

describe('the example ER diagram', () => {
  it('makes an ERD entity per entity, with its attributes as members', async () => {
    const d = await load(EXAMPLE);
    expect(d.entities.map((e) => e.label).sort()).toEqual(['CHUNK', 'DOCTYPE', 'DOCUMENT', 'EMBEDDING', 'METADATA', 'USER']);
    expect(d.membersOf('DOCUMENT')).toEqual([
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'user_id', type: 'uuid FK', isPrimaryKey: false },
      { name: 'title', type: 'string', isPrimaryKey: false },
      { name: 'status', type: 'string', isPrimaryKey: false },
      { name: 'doctype_id', type: 'int FK', isPrimaryKey: false },
      { name: 'uploaded_at', type: 'datetime', isPrimaryKey: false },
    ]);
    expect(d.warnings ?? []).toEqual([]);
    expect(d.libraryDefs?.map((def) => def.type)).toEqual(['erd-entity']);
  });

  it('makes each relationship an ERD connector with its crow’s-foot ends and label', async () => {
    const d = await load(EXAMPLE);
    expect(d.connectors).toHaveLength(5);
    const ends = (a: string, b: string) => {
      const c = d.between(a, b);
      return [c.startCardinality, c.endCardinality, c.label];
    };
    expect(ends('USER', 'DOCUMENT')).toEqual(['one', 'zero-many', 'uploads']);
    expect(ends('DOCUMENT', 'CHUNK')).toEqual(['one', 'one-many', 'split into']);
    expect(ends('DOCUMENT', 'DOCTYPE')).toEqual(['zero-many', 'one', 'classified as']);
    expect(ends('CHUNK', 'EMBEDDING')).toEqual(['one', 'zero-one', 'vectorized as']);
    for (const c of d.connectors) {
      expect(c.connectorType).toBe('erd');
      expect([c.startArrowStyle, c.endArrowStyle]).toEqual(['none', 'none']);
      expect(c.lineStyle).toBe('solid');
    }
  });

  it('gives every entity room for all its members, and keeps entities apart', async () => {
    const d = await load(EXAMPLE);
    for (const e of d.entities) {
      const members = (e.customProperties as { members: Member[] }).members;
      const header = Math.min(30, e.height * 0.35);
      if (members.length > 0) expect(entityMemberRows(e.height - header - 10, members.length, 2).shown).toBe(members.length);
      // The longest row fits across at about 7px a character.
      const longest = Math.max(0, ...members.map((m) => `${m.name}: ${m.type}`.length));
      expect(e.width).toBeGreaterThanOrEqual(longest * 7 + 16);
    }
    for (const a of d.entities) {
      for (const b of d.entities) {
        if (a === b) continue;
        const p = box(a);
        const q = box(b);
        expect(p.minX < q.maxX && q.minX < p.maxX && p.minY < q.maxY && q.minY < p.maxY).toBe(false);
      }
    }
  });
});

describe('syntax', () => {
  it('a non-identifying relationship (..) is dashed', async () => {
    const d = await load('erDiagram\n  A ||..o{ B : has');
    expect(d.connectors[0]!.lineStyle).toBe('dashed');
  });

  it('an entity alias is its title', async () => {
    const d = await load('erDiagram\n  p["Person"] {\n    string name\n  }\n  p ||--o{ c : owns');
    expect(d.entities.map((e) => e.label).sort()).toEqual(['Person', 'c']);
  });

  it('keys and comments: PK underlined, other keys kept with the type, comments left out', async () => {
    const d = await load('erDiagram\n  T {\n    int id PK "the key"\n    string code UK\n    int ref FK, UK\n  }');
    expect(d.membersOf('T')).toEqual([
      { name: 'id', type: 'int', isPrimaryKey: true },
      { name: 'code', type: 'string UK', isPrimaryKey: false },
      { name: 'ref', type: 'int FK,UK', isPrimaryKey: false },
    ]);
  });

  it('an entity only named in a relationship has no members', async () => {
    const d = await load('erDiagram\n  A ||--|| B : is');
    expect(d.membersOf('A')).toEqual([]);
  });

  it('reports lines it cannot read', async () => {
    const d = await load('erDiagram\n  A ||--|| B : is\n  A one or more B : words\n  T {\n    this is not an attribute line\n  }');
    expect(d.warnings?.find((w) => w.kind === 'er-unread')?.count).toBe(2);
  });

  it('follows a direction statement', async () => {
    const d = await load('erDiagram\n  direction LR\n  A ||--|| B : is');
    expect(d.entity('B').x).toBeGreaterThan(d.entity('A').x);
    expect(d.entity('B').y).toBe(d.entity('A').y);
  });
});
