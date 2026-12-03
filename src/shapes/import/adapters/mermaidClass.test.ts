/**
 * Mermaid `classDiagram` import: classes become UML classes with their
 * attributes, methods and stereotype; relationships UML connectors with their
 * markers. It used to be reported as not supported.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mermaidAdapter } from './mermaidAdapter';
import type { ConnectorShape, LibraryShape } from '../../Shape';
import type { UMLClassMember } from '../../library/umlClassShapes';
import { classContentOf, fitClassBox, layoutClassBox } from '../../library/umlClassLayout';
import { measureFontText } from '../../label/fontMeasure';

const EXAMPLE = readFileSync(resolve(process.cwd(), 'src/shapes/import/adapters/__fixtures__/example-class.mermaid'), 'utf8');

interface Props {
  className: string;
  attributes: UMLClassMember[];
  methods: UMLClassMember[];
  stereotype?: string;
}

async function load(src: string) {
  const result = await mermaidAdapter.import(src);
  const classes = result.shapes.filter((s): s is LibraryShape => s.type === 'uml-class');
  const connectors = result.shapes.filter((s): s is ConnectorShape => s.type === 'connector');
  const cls = (title: string) => classes.find((c) => c.label === title)!;
  const props = (title: string) => cls(title).customProperties as unknown as Props;
  const between = (a: string, b: string) => connectors.find((c) => c.startShapeId === cls(a).id && c.endShapeId === cls(b).id)!;
  return { ...result, classes, connectors, cls, props, between };
}

const m = (name: string, type: string, visibility: UMLClassMember['visibility'] = '+', isStatic = false): UMLClassMember => ({
  name,
  type,
  visibility,
  isStatic,
});

describe('the example class diagram', () => {
  it('makes a UML class per class, with its attributes, methods and stereotype', async () => {
    const d = await load(EXAMPLE);
    expect(d.classes.map((c) => c.label).sort()).toEqual(['Chunk', 'Document', 'Metadata', 'OcrProcessor', 'PdfProcessor', 'Processor']);
    expect(d.props('Document').attributes).toEqual([
      m('id', 'String'),
      m('title', 'String'),
      m('type', 'DocType'),
      m('status', 'Status'),
      m('uploadedAt', 'DateTime'),
    ]);
    expect(d.props('Document').methods).toEqual([m('process()', 'void'), m('reindex()', 'void')]);
    expect(d.props('Chunk').attributes).toContainEqual(m('embedding', 'float[]'));
    expect(d.props('Processor').stereotype).toBe('interface');
    expect(d.props('Processor').methods).toEqual([m('extract(Document)', 'Chunk[]')]);
    expect(d.libraryDefs?.map((def) => def.type)).toEqual(['uml-class']);
  });

  it('makes each relationship a UML connector with its markers, line and label', async () => {
    const d = await load(EXAMPLE);
    expect(d.connectors).toHaveLength(5);
    const rel = (a: string, b: string) => {
      const c = d.between(a, b);
      return [c.startUMLMarker, c.endUMLMarker, c.lineStyle, c.label];
    };
    expect(rel('Document', 'Chunk')).toEqual(['diamond-filled', 'none', 'solid', 'contains (1 to many)']);
    expect(rel('Processor', 'PdfProcessor')).toEqual(['triangle', 'none', 'dashed', 'implements']);
    expect(rel('Document', 'Processor')).toEqual(['none', 'arrow', 'dashed', 'uses']);
    for (const c of d.connectors) {
      expect(c.connectorType).toBe('uml-class');
      expect([c.startArrowStyle, c.endArrowStyle]).toEqual(['none', 'none']);
    }
    expect(d.warnings?.find((w) => w.kind === 'class-multiplicity')).toMatchObject({ count: 2, note: true });
    expect(d.warnings?.some((w) => w.kind === 'class-unread')).toBe(false);
  });

  it('gives every member a row at full size, and keeps classes apart', async () => {
    const d = await load(EXAMPLE);
    for (const c of d.classes) {
      // The class box's own layout (DSK-300): at full size, every member has a row.
      expect(layoutClassBox(classContentOf(c)!, c.height).scale).toBe(1);
      expect(c.width).toBeGreaterThanOrEqual(fitClassBox(classContentOf(c)!, measureFontText).width);
      // Never smaller than a new class from the palette.
      expect(c.width).toBeGreaterThanOrEqual(160);
      expect(c.height).toBeGreaterThanOrEqual(120);
    }
    const box = (s: LibraryShape) => ({ minX: s.x - s.width / 2, maxX: s.x + s.width / 2, minY: s.y - s.height / 2, maxY: s.y + s.height / 2 });
    for (const a of d.classes)
      for (const b of d.classes) {
        if (a === b) continue;
        const p = box(a);
        const q = box(b);
        expect(p.minX < q.maxX && q.minX < p.maxX && p.minY < q.maxY && q.minY < p.maxY).toBe(false);
      }
  });
});

describe('syntax', () => {
  it.each([
    ['A <|-- B', 'triangle', 'none', 'solid'],
    ['A --|> B', 'none', 'triangle', 'solid'],
    ['A ..|> B', 'none', 'triangle', 'dashed'],
    ['A *-- B', 'diamond-filled', 'none', 'solid'],
    ['A o-- B', 'diamond', 'none', 'solid'],
    ['A --> B', 'none', 'arrow', 'solid'],
    ['A ..> B', 'none', 'arrow', 'dashed'],
    ['A -- B', 'none', 'none', 'solid'],
    ['A .. B', 'none', 'none', 'dashed'],
  ])('%s', async (rel, start, end, line) => {
    const d = await load(`classDiagram\n  ${rel}`);
    const c = d.connectors[0]!;
    expect([c.startUMLMarker, c.endUMLMarker, c.lineStyle]).toEqual([start, end, line]);
  });

  it('a plain link to a class whose name starts with o is not an aggregation', async () => {
    const d = await load('classDiagram\n  Customer -- orders');
    expect(d.classes.map((c) => c.label).sort()).toEqual(['Customer', 'orders']);
    expect([d.connectors[0]!.startUMLMarker, d.connectors[0]!.endUMLMarker]).toEqual(['none', 'none']);
  });

  it('members by colon lines, visibility, statics, generics and name: Type attributes', async () => {
    const d = await load('classDiagram\n  class Shop\n  Shop : -List~Order~ orders\n  Shop : #count$\n  Shop : +open() bool\n  Shop : ~total: int\n  Shop : +make()$ Shop');
    expect(d.props('Shop').attributes).toEqual([m('orders', 'List<Order>', '-'), m('count', '', '#', true), m('total', 'int', '~')]);
    expect(d.props('Shop').methods).toEqual([m('open()', 'bool'), m('make()', 'Shop', '+', true)]);
  });

  it('a stereotype line outside the class, and a class label', async () => {
    const d = await load('classDiagram\n  class Store["Order store"]\n  <<interface>> Store');
    expect(d.cls('Order store')).toBeDefined();
    expect(d.props('Order store').stereotype).toBe('interface');
  });

  it('reports lines it cannot read', async () => {
    const d = await load('classDiagram\n  A --> B\n  note "a note"\n  namespace Shapes {');
    expect(d.warnings?.find((w) => w.kind === 'class-unread')?.count).toBe(2);
  });
});
