/**
 * Imported nodes keep their shapes: a database is a cylinder, a hexagon a
 * hexagon. They used to come in as plain boxes, though the shapes exist.
 */
import { describe, expect, it } from 'vitest';
import type { LibraryShape, Shape } from '../../Shape';
import { drawioAdapter } from './drawioAdapter';
import { mermaidAdapter } from './mermaidAdapter';

/** What a shape is: its type, with the setting that tells one use of it from another. */
const kindOf = (shape: Shape) => {
  const custom = (shape as LibraryShape).customProperties as Record<string, unknown> | undefined;
  const setting = custom && Object.values(custom)[0];
  return setting === undefined ? shape.type : `${shape.type} (${String(setting)})`;
};
const labelOf = (shape: Shape) => (shape as LibraryShape).label;

describe('Mermaid', () => {
  const nodes = async (source: string) => {
    const { shapes, warnings } = await mermaidAdapter.import(`flowchart TD\n${source}`);
    return { nodes: shapes.filter((s) => s.type !== 'connector').map((s) => [labelOf(s), kindOf(s)]), shapes, warnings };
  };

  it.each([
    ['A[(Orders)]', 'cylinder'],
    ['A{{Set up}}', 'preparation'],
    ['A[/Read/]', 'data'],
    ['A[\\Write\\]', 'data'],
    ['A[/Sort\\]', 'trapezoid (bottom)'],
    ['A[\\Check\\/]'.replace('\\/]', '/]'), 'trapezoid (top)'],
    ['A(((Stop)))', 'ellipse'],
    ['A((Go))', 'ellipse'],
    ['A>Note]', 'rectangle'],
    ['A[[Run]]', 'predefined-process'],
  ])('%s is a %s', async (source, kind) => {
    const label = /[A-Z][a-z]+( [a-z]+)?/.exec(source.slice(1))![0];
    expect((await nodes(source)).nodes).toEqual([[label, kind]]);
  });

  it('reads each node of a line on its own', async () => {
    const { nodes: read, shapes } = await nodes('A[/One\\] --> B[/Two/] --> C[(Three)] --> D(((Four))) --> E>Five]');
    expect(read).toEqual([
      ['One', 'trapezoid (bottom)'],
      ['Two', 'data'],
      ['Three', 'cylinder'],
      ['Four', 'ellipse'],
      ['Five', 'rectangle'],
    ]);
    expect(shapes.filter((s) => s.type === 'connector')).toHaveLength(4);
  });

  it.each([
    ['A@{ shape: cyl, label: "Orders" }', 'Orders', 'cylinder'],
    ['A@{ shape: das, label: "Events" }', 'Events', 'queue'],
    ['A@{ label: "Sort, then check", shape: manual }', 'Sort, then check', 'trapezoid (top)'],
    ['A@{ shape: doc, label: Report }', 'Report', 'document'],
    ['A@{ shape: hexagon }', 'A', 'preparation'],
    ['A@{ shape: tri, label: "Up" }', 'Up', 'polygon (3)'],
    ['A@{ shape: cloud, label: "Hosted" }', 'Hosted', 'cloud'],
    ['A@{ shape: bow-rect, label: "No shape for it" }', 'No shape for it', 'rectangle'],
    ["A@{ shape: cyl, label: 'Orders, all' }", 'Orders, all', 'cylinder'],
    ["A@{ label: 'It''s here', shape: cyl }", "It's here", 'cylinder'],
    ['A{Paid?}\nA@{ label: "Settled?" }', 'Settled?', 'diamond'],
    ['A{Paid?}\nA@{ h: 60 }', 'Paid?', 'diamond'],
  ])('%s: the named form', async (source, label, kind) => {
    expect((await nodes(source)).nodes).toEqual([[label, kind]]);
  });

  it('joins nodes written in the named form', async () => {
    const { nodes: read, shapes } = await nodes('A@{ shape: cyl, label: "Orders" } --> B\nB@{ shape: rounded, label: "Report" }');
    expect(read).toEqual([['Orders', 'cylinder'], ['Report', 'rectangle']]);
    expect(shapes.filter((s) => s.type === 'connector')).toHaveLength(1);
  });

  it('leaves a subgraph alone that is only set up in the named form', async () => {
    const source = 'C --> one\nsubgraph one\n  A --> B\nend\none@{ view: collapsed }';
    const { nodes: read } = await nodes(source);
    expect(read).toEqual((await nodes(source.replace(/\none@.*/, ''))).nodes);
  });

  it('keeps every node of a line whose label starts with a slash', async () => {
    const { nodes: read, shapes } = await nodes('A[/api/users] --> B[/Sort\\] --> C[End]');
    expect(read).toEqual([['/api/users', 'rectangle'], ['Sort', 'trapezoid (bottom)'], ['End', 'rectangle']]);
    expect(shapes.filter((s) => s.type === 'connector')).toHaveLength(2);
  });

  it.each([
    ['white', "the outline's"],
    ['#ffffff', 'auto'],
    ['none', 'auto'],
    ['transparent', 'auto'],
  ])('colours the label to suit a fill of %s: %s', async (fill, color) => {
    const { shapes } = await nodes(`A[It]\nclassDef c fill:${fill}\nclass A c`);
    expect((shapes[0] as LibraryShape).labelColor ?? "the outline's").toBe(color);
  });

  it("gives labels an automatic colour, unless the diagram's own style has one", async () => {
    const { shapes } = await nodes('A[Plain] --> B[(Store)] --> C[Styled]\nclassDef hot color:#ff0000\nclass C hot');
    expect(shapes.filter((s) => s.type !== 'connector').map((s) => (s as LibraryShape).labelColor)).toEqual(['auto', 'auto', '#ff0000']);
  });

  it("makes room for the label inside a shape that isn't all label", async () => {
    const size = async (source: string) => (await nodes(source)).shapes[0] as LibraryShape;
    const box = await size('A[A label of some length]');
    const cylinder = await size('A[(A label of some length)]');
    expect(cylinder.height).toBeGreaterThan(box.height * 1.5);
    expect((await size('A{{A label of some length}}')).width).toBeGreaterThan(box.width);
    expect((await size('A[/A label of some length\\]')).width).toBeGreaterThan(box.width);
  });
});

describe('draw.io', () => {
  const cell = (style: string, extra = '') =>
    `<mxCell id="a" value="It" style="${style}" vertex="1" parent="1"><mxGeometry x="10" y="20" width="120" height="60" ${extra} as="geometry"/></mxCell>`;
  const importOne = async (style: string) => {
    const { shapes, warnings } = await drawioAdapter.import(
      `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cell(style)}</root></mxGraphModel>`,
    );
    return { shape: shapes[0] as LibraryShape, warnings: warnings ?? [] };
  };

  it.each([
    ['shape=cylinder3;whiteSpace=wrap;size=15', 'cylinder'],
    ['shape=hexagon;perimeter=hexagonPerimeter2', 'preparation'],
    ['shape=process;whiteSpace=wrap', 'predefined-process'],
    ['shape=document;whiteSpace=wrap', 'document'],
    ['ellipse;shape=cloud;whiteSpace=wrap', 'cloud'],
    ['shape=parallelogram;perimeter=parallelogramPerimeter', 'data'],
    ['shape=trapezoid;perimeter=trapezoidPerimeter', 'trapezoid (bottom)'],
    ['triangle;whiteSpace=wrap', 'polygon (3)'],
    ['shape=callout;whiteSpace=wrap', 'callout'],
    ['shape=note;whiteSpace=wrap', 'uml-note'],
    ['shape=umlActor;verticalLabelPosition=bottom', 'actor'],
    ['shape=singleArrow;whiteSpace=wrap', 'block-arrow (right)'],
    ['shape=singleArrow;direction=west', 'block-arrow (left)'],
    ['shape=singleArrow;direction=north', 'block-arrow (up)'],
    ['shape=singleArrow;direction=south', 'block-arrow (down)'],
    ['shape=singleArrow;flipH=1', 'block-arrow (left)'],
    ['shape=singleArrow;direction=south;flipV=1;flipH=1', 'block-arrow (up)'],
    ['shape=doubleArrow;whiteSpace=wrap', 'block-arrow (left-right)'],
    ['shape=doubleArrow;direction=south', 'block-arrow (up-down)'],
    ['ellipse;html=1;shape=startState;fillColor=#000000', 'ellipse'],
    ['ellipse;shape=umlEntity;whiteSpace=wrap', 'ellipse'],
    ['rounded=1;absoluteArcSize=1;arcSize=50', 'rectangle'],
    ['shape=manualInput;whiteSpace=wrap', 'manual-input'],
    ['shape=offPageConnector;whiteSpace=wrap', 'off-page-connector'],
    ['rounded=1;whiteSpace=wrap;arcSize=50', 'terminator'],
    ['ellipse;shape=doubleEllipse', 'ellipse'],
    ['strokeWidth=2;shape=mxgraph.flowchart.decision', 'diamond'],
    ['shape=mxgraph.flowchart.database', 'cylinder'],
    ['shape=mxgraph.flowchart.direct_data', 'queue'],
    ['shape=mxgraph.flowchart.manual_operation', 'trapezoid (top)'],
    ['shape=mxgraph.flowchart.terminator', 'terminator'],
    ['shape=mxgraph.flowchart.on-page_reference', 'connector-circle'],
  ])('%s is a %s', async (style, kind) => {
    const { shape, warnings } = await importOne(`${style};fillColor=#dae8fc;strokeColor=#6c8ebf`);
    expect([kindOf(shape), labelOf(shape)]).toEqual([kind, 'It']);
    expect([shape.x, shape.y, shape.fill, shape.stroke]).toEqual([70, 50, '#dae8fc', '#6c8ebf']);
    expect(warnings).toEqual([]);
  });

  it('turns an arrow as far as it was turned by hand', async () => {
    expect((await importOne('shape=singleArrow;rotation=180')).shape.rotation).toBeCloseTo(Math.PI);
    expect((await importOne('shape=singleArrow')).shape.rotation).toBe(0);
  });

  it('shrinks a label rather than dropping words of it', async () => {
    expect((await importOne('shape=cylinder3')).shape.labelOverflow).toBe('squeeze-into');
  });

  it.each([
    ['', null, '#2c5282', 'auto'],
    ['fillColor=#dae8fc;strokeColor=none;fontColor=#333333', '#dae8fc', null, '#333333'],
    ['fillColor=default;strokeColor=default;fontColor=default', null, '#2c5282', 'auto'],
    ['fillColor=light-dark(#ffffff, #1d293b);strokeColor=light-dark(rgb(0, 0, 0), #ffffff)', '#ffffff', 'rgb(0, 0, 0)', 'auto'],
  ])('reads its colours: %s', async (colours, fill, stroke, labelColor) => {
    const { shape } = await importOne(`shape=hexagon;${colours}`);
    expect([shape.fill, shape.stroke, shape.labelColor]).toEqual([fill, stroke, labelColor]);
  });

  it('keeps a labelled box, and says so, for a shape there is none for', async () => {
    const { shape, warnings } = await importOne('shape=mxgraph.flowchart.delay');
    expect([shape.type, shape.label]).toEqual(['rectangle', 'It']);
    expect(warnings).toHaveLength(1);
  });
});
