/**
 * Mermaid import adapter (JP-85) — flowchart Phase 1.
 *
 * Mermaid is a coordinate-less text DSL, so this hand-rolls a focused parser
 * for the `flowchart`/`graph` grammar (no heavyweight `mermaid` dependency —
 * project ethos favours light, hand-rolled parsing), maps nodes/edges to
 * existing DocuShark shapes, assigns geometry via the shared `layoutGraph`
 * helper, and hitches edge connectors to the boundary anchor facing the other
 * node via the shared `connectorBinding` helper (JP-196).
 *
 * Scope: flowcharts (the dominant Mermaid use). `classDef`/`class` styling is
 * applied. A `subgraph` becomes a group holding its nodes and the subgraphs
 * inside it (DSK-98), laid out as a unit (`layoutClusters`); an edge to a
 * subgraph attaches to its node nearest the other end, and says so.
 * ER diagrams import as ERD entities and relationships (`mermaidEr`), and
 * class diagrams as UML classes and relationships (`mermaidClass`), and state
 * diagrams through this flowchart builder (`mermaidState`), and sequence
 * diagrams as lifelines and messages (`mermaidSequence`). Other Mermaid kinds
 * are recognised but reported as not-yet-supported rather than failing. Never
 * silent loss.
 */

import { nanoid } from 'nanoid';
import type { ImportAdapter, ImportResult, ImportWarning } from '../ImportAdapter';
import type { Shape } from '../../Shape';
import {
  DEFAULT_RECTANGLE,
  DEFAULT_ELLIPSE,
  DEFAULT_CONNECTOR,
  DEFAULT_LIBRARY_SHAPE,
  DEFAULT_GROUP,
} from '../../Shape';
import type { GraphDirection, Point } from '../layoutGraph';
import { layoutClusters, type Cluster, type ClusterBox } from '../layoutClusters';
import { nearestEdgeAnchor, type AnchorBox } from '../connectorBinding';
import { importMermaidEr } from './mermaidEr';
import { importMermaidClass } from './mermaidClass';
import { importMermaidState } from './mermaidState';
import { importMermaidSequence } from './mermaidSequence';

/** Node shape kinds we map from Mermaid bracket syntax. */
export type MerShape =
  | 'rectangle'
  | 'rounded'
  | 'ellipse'
  | 'terminator'
  | 'diamond'
  | 'data'
  | 'predefined-process';

export interface MerNode {
  id: string;
  label: string;
  shape: MerShape;
  className?: string;
  defined: boolean; // got an explicit shape/label vs. auto-created from an edge
  /** Drawn as this library shape at this size, unlabelled (a state diagram's start, end and bars). */
  library?: { type: string; width: number; height: number };
}

/** A subgraph as parsed: what was mentioned inside it, and the subgraphs inside it. */
export interface MerSubgraph {
  id: string;
  label: string;
  direction?: GraphDirection;
  /** Node ids mentioned directly inside it, in order. */
  mentions: string[];
  /**
   * The nodes it holds, settled when it closes: the ones mentioned in it that
   * no subgraph closed before it claimed. So, as in Mermaid, a node mentioned
   * in an inner subgraph and an outer one is the inner one's, and a node
   * defined outside every subgraph but mentioned in one is that subgraph's.
   */
  nodes: string[];
  children: MerSubgraph[];
}

/** `subgraph id["Label"]`, `subgraph id[Label]`, `subgraph id`, or `subgraph Some title`. */
function parseSubgraphHeader(rest: string, fallbackId: string): { id: string; label: string } {
  const bracket = /^([A-Za-z0-9_]+)\s*\[(.*)\]$/.exec(rest);
  if (bracket) return { id: bracket[1]!, label: cleanLabel(bracket[2]!) || bracket[1]! };
  if (/^[A-Za-z0-9_]+$/.test(rest)) return { id: rest, label: rest };
  return { id: fallbackId, label: cleanLabel(rest) || fallbackId };
}

/** A flow direction token (`TD` is `TB`). */
function toDirection(token: string): GraphDirection {
  const t = token.toUpperCase();
  return t === 'TD' ? 'TB' : (t as GraphDirection);
}

export interface MerEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
  thick: boolean;
  /** An arrowhead at the start (`<--`) and at the end (`-->`); `<-->` has both. */
  startArrow: boolean;
  endArrow: boolean;
}

/** Mermaid bracket pairs → shape kind, longest opener first so `([` beats `(`. */
const NODE_BRACKETS: Array<{ open: string; close: string; shape: MerShape }> = [
  { open: '([', close: '])', shape: 'terminator' },
  { open: '[[', close: ']]', shape: 'predefined-process' },
  { open: '[(', close: ')]', shape: 'rectangle' }, // cylinder/db — no cylinder shape yet
  { open: '((', close: '))', shape: 'ellipse' },
  { open: '{{', close: '}}', shape: 'rectangle' }, // hexagon — no hexagon shape yet
  { open: '[/', close: '/]', shape: 'data' },
  { open: '[\\', close: '\\]', shape: 'data' },
  { open: '{', close: '}', shape: 'diamond' },
  { open: '[', close: ']', shape: 'rectangle' },
  { open: '(', close: ')', shape: 'rounded' },
];

/** Clean a Mermaid label: strip wrapping quotes, turn <br> and literal `\n` into
 * newlines, drop tags. Conversion happens here, per-label after extraction — not
 * on the raw source, whose parse is line-based (a stray newline would split a
 * node definition across lines). */
function cleanLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}

interface NodeMatch {
  id: string;
  shape?: MerShape;
  label?: string;
  end: number;
}

/** Match `id` + optional shape bracket at `line[i]`. */
function matchNode(line: string, i: number): NodeMatch | null {
  const idMatch = /^[A-Za-z0-9_]+/.exec(line.slice(i));
  if (!idMatch) return null;
  const id = idMatch[0];
  let j = i + id.length;

  for (const b of NODE_BRACKETS) {
    if (line.startsWith(b.open, j)) {
      const closeIdx = line.indexOf(b.close, j + b.open.length);
      if (closeIdx !== -1) {
        const inner = line.slice(j + b.open.length, closeIdx);
        return { id, shape: b.shape, label: cleanLabel(inner), end: closeIdx + b.close.length };
      }
    }
  }
  return { id, end: j }; // bare reference
}

interface EdgeMatch {
  label?: string;
  dashed: boolean;
  thick: boolean;
  startArrow: boolean;
  endArrow: boolean;
  /** Circle (`o`) and cross (`x`) ends, which connectors can't draw: they're drawn plain. */
  plainEnds: number;
  end: number;
}

/** Match an edge operator (+ optional `|label|`) at `line[i]`. */
function matchEdge(line: string, i: number): EdgeMatch | null {
  const rest = line.slice(i);
  // An end is an arrowhead (`<`, `>`), a circle (`o`) or a cross (`x`).
  const op = /^\s*([<ox]?[-.=]{2,}[>ox]?)/.exec(rest);
  if (!op) return null;
  const token = op[1]!;
  let end = i + op[0].length;

  let label: string | undefined;
  const lbl = /^\s*\|([^|]*)\|/.exec(line.slice(end));
  if (lbl) {
    label = cleanLabel(lbl[1]!);
    end += lbl[0].length;
  }

  return {
    ...(label !== undefined ? { label } : {}),
    dashed: token.includes('.'),
    thick: token.includes('='),
    startArrow: token.startsWith('<'),
    endArrow: token.endsWith('>'),
    plainEnds: Number(/^[ox]/.test(token)) + Number(/[ox]$/.test(token)),
    end,
  };
}

export interface ClassStyle {
  fill?: string;
  stroke?: string;
  labelColor?: string;
}

/** Parse a `classDef` style list (`fill:#x,stroke:#y,color:#z`). */
export function parseClassStyle(styleStr: string): ClassStyle {
  const style: ClassStyle = {};
  for (const part of styleStr.split(',')) {
    const [k, v] = part.split(':').map((s) => s.trim());
    if (!k || !v) continue;
    if (k === 'fill') style.fill = v;
    else if (k === 'stroke') style.stroke = v;
    else if (k === 'color') style.labelColor = v;
  }
  return style;
}

const FENCE = /^```(?:mermaid)?\s*|\s*```$/g;
/**
 * Front matter: a `---` block of settings (a title, a config) before the
 * diagram, which newer Mermaid writes. It isn't part of the diagram.
 */
const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** A subgraph's group: a faint wash and a thin border, readable in either theme. */
const SUBGRAPH_FILL = 'rgba(148, 163, 184, 0.12)';
const SUBGRAPH_BORDER = '#94a3b8';

function importMermaid(raw: string): ImportResult {
  const fenced = raw.replace(FENCE, '').trim();
  // Read past front matter; its title has nowhere to go, so the report says so.
  const front = FRONT_MATTER.exec(fenced);
  const title = front ? /^title:\s*(.+?)\s*$/m.exec(front[1]!)?.[1]?.replace(/^["']|["']$/g, '') : undefined;
  const result = importDiagram(front ? fenced.slice(front[0].length).trim() : fenced);
  if (!title) return result;
  return { ...result, warnings: [...(result.warnings ?? []), { kind: 'front-matter', detail: `the title "${title}" isn't drawn` }] };
}

/** A diagram's text, fence and front matter removed. */
function importDiagram(text: string): ImportResult {
  const warnings: ImportWarning[] = [];
  const rawLines = text.split('\n');

  // Strip comments + blanks; keep the rest in order.
  const lines = rawLines
    .map((l) => l.replace(/%%\{.*?\}%%/g, '').trim())
    .filter((l) => l.length > 0 && !l.startsWith('%%'));

  const header = lines[0] ?? '';
  const fc = /^(?:flowchart|graph)\s+(TB|TD|BT|LR|RL)?/i.exec(header);
  if (!fc) {
    if (/^erDiagram\b/i.test(header)) return importMermaidEr(lines);
    if (/^classDiagram\b/i.test(header)) return importMermaidClass(lines);
    if (/^stateDiagram(?:-v2)?\b/i.test(header)) return importMermaidState(lines, { buildFlowchart, parseClassStyle });
    if (/^sequenceDiagram\b/i.test(header)) return importMermaidSequence(lines);
    const other = /^(gantt|pie|journey|mindmap|gitGraph)/i.exec(header);
    const detail = other
      ? `Mermaid ${other[1]} is not supported yet (flowcharts, class, ER, state and sequence diagrams for now)`
      : 'not a recognised Mermaid flowchart';
    return { shapes: [], warnings: [{ kind: other ? 'unsupported-diagram' : 'parse', detail }] };
  }

  const direction = toDirection(fc[1] ?? 'TB');

  const nodes = new Map<string, MerNode>();
  const edges: MerEdge[] = [];
  const classStyles = new Map<string, ClassStyle>();
  const root: MerSubgraph = { id: '', label: '', mentions: [], nodes: [], children: [] };
  const subgraphs: MerSubgraph[] = [];
  const open: MerSubgraph[] = [root];
  const claimed = new Set<string>();
  let plainEnds = 0;
  const closeSubgraph = () => {
    const sg = open.pop()!;
    for (const id of sg.mentions) {
      if (claimed.has(id)) continue;
      claimed.add(id);
      sg.nodes.push(id);
    }
    open[open.length - 1]!.children.push(sg);
  };

  const ensureNode = (id: string, shape?: MerShape, label?: string): MerNode => {
    let node = nodes.get(id);
    if (!node) {
      node = { id, label: label ?? id, shape: shape ?? 'rectangle', defined: !!shape };
      nodes.set(id, node);
    } else if (shape) {
      node.shape = shape;
      if (label !== undefined) node.label = label;
      node.defined = true;
    }
    return node;
  };

  for (const line of lines.slice(1)) {
    if (/^subgraph\b/i.test(line)) {
      const header = parseSubgraphHeader(line.replace(/^subgraph\s*/i, '').trim(), `subgraph-${subgraphs.length + 1}`);
      const sg: MerSubgraph = { ...header, mentions: [], nodes: [], children: [] };
      subgraphs.push(sg);
      open.push(sg);
      continue;
    }
    if (/^end$/i.test(line)) {
      if (open.length > 1) closeSubgraph();
      continue;
    }
    if (/^direction\b/i.test(line)) {
      const d = /^direction\s+(TB|TD|BT|LR|RL)\b/i.exec(line);
      if (d && open.length > 1) open[open.length - 1]!.direction = toDirection(d[1]!);
      continue;
    }

    const classDef = /^classDef\s+(\w+)\s+(.+)$/i.exec(line);
    if (classDef) {
      classStyles.set(classDef[1]!, parseClassStyle(classDef[2]!));
      continue;
    }
    const classAssign = /^class\s+([\w,\s]+?)\s+(\w+)$/i.exec(line);
    if (classAssign) {
      const className = classAssign[2]!;
      for (const id of classAssign[1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
        ensureNode(id).className = className;
      }
      continue;
    }
    if (/^(style|linkStyle)\b/i.test(line)) continue; // direct styling — Phase 1 skip

    // Otherwise a node/edge chain: parse node (edge node)*.
    let i = 0;
    let prevId: string | null = null;
    let pending: EdgeMatch | null = null;
    while (i < line.length) {
      while (i < line.length && line[i] === ' ') i++;
      if (i >= line.length) break;

      // After a node, an edge comes next: read it first, so one that starts
      // with a circle or cross end (`o--o`, `x--x`) isn't taken for a node.
      if (prevId && !pending) {
        const edgeM = matchEdge(line, i);
        if (edgeM) {
          pending = edgeM;
          i = edgeM.end;
          continue;
        }
      }

      const nodeM = matchNode(line, i);
      if (nodeM) {
        const node = ensureNode(nodeM.id, nodeM.shape, nodeM.label);
        const inside = open[open.length - 1]!;
        if (inside !== root && !inside.mentions.includes(node.id)) inside.mentions.push(node.id);
        if (pending && prevId) {
          edges.push({
            from: prevId,
            to: node.id,
            ...(pending.label !== undefined ? { label: pending.label } : {}),
            dashed: pending.dashed,
            thick: pending.thick,
            startArrow: pending.startArrow,
            endArrow: pending.endArrow,
          });
          plainEnds += pending.plainEnds;
          pending = null;
        }
        prevId = node.id;
        i = nodeM.end;
        continue;
      }

      const edgeM = prevId ? matchEdge(line, i) : null;
      if (edgeM) {
        pending = edgeM;
        i = edgeM.end;
        continue;
      }
      break; // unparseable remainder
    }
  }

  while (open.length > 1) closeSubgraph(); // a subgraph left open at the end

  return buildFlowchart({ direction, nodes, edges, root, subgraphs, classStyles, plainEnds, warnings });
}

/**
 * A parsed flowchart: its nodes, edges and subgraphs (each holding the nodes
 * settled as its own, `root` holding the top-level subgraphs). A state diagram
 * builds one too, and is drawn by the same code.
 */
export interface FlowModel {
  direction: GraphDirection;
  nodes: Map<string, MerNode>;
  edges: MerEdge[];
  root: MerSubgraph;
  subgraphs: MerSubgraph[];
  classStyles: Map<string, ClassStyle>;
  /** Circle and cross edge ends drawn plain. */
  plainEnds: number;
  warnings: ImportWarning[];
}

/** Lay a parsed flowchart out and make its shapes: nodes, subgraphs as groups, and connectors. */
export function buildFlowchart(model: FlowModel): ImportResult {
  const { direction, nodes, edges, root, subgraphs, classStyles, plainEnds, warnings } = model;
  // An id that names a subgraph, used in an edge, is the subgraph, not a node
  // (unless a node of that id was defined). A subgraph holding nothing makes
  // no group, and an edge to it keeps the plain node it always made.
  const subgraphById = new Map(subgraphs.map((sg) => [sg.id, sg]));
  const namesSubgraph = (id: string) => subgraphById.has(id) && !nodes.get(id)?.defined;
  for (const sg of subgraphs) sg.nodes = sg.nodes.filter((id) => !namesSubgraph(id));
  const holdsAnything = (sg: MerSubgraph): boolean => sg.nodes.length > 0 || sg.children.some(holdsAnything);
  const prune = (sg: MerSubgraph) => {
    sg.children = sg.children.filter(holdsAnything);
    sg.children.forEach(prune);
  };
  prune(root);
  const kept = subgraphs.filter(holdsAnything);
  const clusterKey = new Map(kept.map((sg, i) => [sg, `\u0000subgraph-${i}`]));
  const endpointSubgraph = (id: string): MerSubgraph | undefined => {
    const sg = namesSubgraph(id) ? subgraphById.get(id) : undefined;
    return sg && clusterKey.has(sg) ? sg : undefined;
  };
  for (const [id, sg] of subgraphById) if (clusterKey.has(sg) && namesSubgraph(id)) nodes.delete(id);
  const inSubgraph = new Set(kept.flatMap((sg) => sg.nodes));
  root.nodes = Array.from(nodes.keys()).filter((id) => !inSubgraph.has(id));

  if (nodes.size === 0) {
    return { shapes: [], warnings: [...warnings, { kind: 'parse', detail: 'no flowchart nodes found' }] };
  }

  // Size each node from its label, then lay the graph out.
  const sizeOf = (node: MerNode): { width: number; height: number } => {
    if (node.library) return { width: node.library.width, height: node.library.height };
    const labelLines = node.label.split('\n');
    const longest = Math.max(1, ...labelLines.map((l) => l.length));
    let width = Math.min(260, Math.max(96, longest * 8 + 32));
    // The width is capped, so a long line wraps: count the lines it wraps into,
    // or the label is cut off at the bottom of its box.
    const wrapped = labelLines.reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 8) / (width - 32))), 0);
    let height = Math.max(48, wrapped * 22 + 24);
    if (node.shape === 'diamond') { width += 28; height += 16; }
    if (node.shape === 'ellipse' || node.shape === 'terminator') width += 12;
    return { width, height };
  };

  const sizes = new Map<string, { width: number; height: number }>();
  for (const node of nodes.values()) sizes.set(node.id, sizeOf(node));

  // Edges in layout terms: an end naming a subgraph is that subgraph's cluster.
  const endKey = (id: string) => {
    const sg = endpointSubgraph(id);
    return sg ? clusterKey.get(sg)! : id;
  };
  const layoutEdges = edges.map((e) => ({ from: endKey(e.from), to: endKey(e.to) }));

  // Everything a subgraph holds, for Mermaid's direction rule: a subgraph keeps
  // its own direction only while no edge crosses its border (an edge to the
  // subgraph itself doesn't); otherwise it follows the one around it.
  const holds = new Map<MerSubgraph, Set<string>>();
  const collect = (sg: MerSubgraph): Set<string> => {
    const set = new Set<string>(sg.nodes);
    for (const child of sg.children) {
      set.add(clusterKey.get(child)!);
      for (const id of collect(child)) set.add(id);
    }
    holds.set(sg, set);
    return set;
  };
  collect(root);
  const toCluster = (sg: MerSubgraph): Cluster => {
    const key = clusterKey.get(sg)!;
    const inside = holds.get(sg)!;
    const crosses = layoutEdges.some(
      (e) => e.from !== key && e.to !== key && inside.has(e.from) !== inside.has(e.to),
    );
    return {
      id: key,
      ...(sg.direction && !crosses ? { direction: sg.direction } : {}),
      labelWidth: Math.max(...sg.label.split('\n').map((l) => l.length)) * 8 + 16,
      nodes: sg.nodes,
      clusters: sg.children.map(toCluster),
    };
  };
  const layout = layoutClusters(
    { id: '\u0000root', nodes: root.nodes, clusters: root.children.map(toCluster) },
    Array.from(nodes.values()).map((n) => ({ id: n.id, ...sizes.get(n.id)! })),
    layoutEdges,
    direction,
  );
  const positions = layout.positions;

  const shapes: Shape[] = [];
  const idMap = new Map<string, string>(); // mermaid id → DocuShark shape id

  for (const node of nodes.values()) {
    const size = sizes.get(node.id)!;
    const pos = positions.get(node.id) ?? { x: 0, y: 0 };
    const style = node.className ? classStyles.get(node.className) : undefined;
    const id = nanoid();
    idMap.set(node.id, id);

    const base = { id, x: pos.x, y: pos.y, rotation: 0, opacity: 1, locked: false, visible: true };
    const styleProps = {
      ...(style?.fill ? { fill: style.fill } : {}),
      ...(style?.stroke ? { stroke: style.stroke } : {}),
      ...(style?.labelColor ? { labelColor: style.labelColor } : {}),
    };

    if (node.library) {
      shapes.push({
        ...DEFAULT_LIBRARY_SHAPE, ...base, type: node.library.type,
        width: size.width, height: size.height, label: '', ...styleProps,
      } as Shape);
    } else if (node.shape === 'ellipse') {
      shapes.push({
        ...DEFAULT_ELLIPSE, ...base, type: 'ellipse',
        radiusX: size.width / 2, radiusY: size.height / 2, label: node.label, ...styleProps,
      } as Shape);
    } else if (node.shape === 'rectangle' || node.shape === 'rounded') {
      shapes.push({
        ...DEFAULT_RECTANGLE, ...base, type: 'rectangle',
        width: size.width, height: size.height,
        cornerRadius: node.shape === 'rounded' ? 12 : 0, label: node.label, ...styleProps,
      } as Shape);
    } else {
      // Flowchart library shapes: terminator / diamond / data / predefined-process.
      shapes.push({
        ...DEFAULT_LIBRARY_SHAPE, ...base, type: node.shape,
        width: size.width, height: size.height, label: node.label, ...styleProps,
      } as Shape);
    }
  }

  // Subgraphs → groups, inner ones first: each holds its own nodes and the
  // groups of the subgraphs inside it.
  const groupIds = new Map<MerSubgraph, string>();
  const addGroup = (sg: MerSubgraph) => {
    sg.children.forEach(addGroup);
    const box: ClusterBox = layout.boxes.get(clusterKey.get(sg)!)!;
    const id = nanoid();
    groupIds.set(sg, id);
    shapes.push({
      ...DEFAULT_GROUP,
      id,
      type: 'group',
      x: box.cx,
      y: box.cy,
      rotation: 0,
      opacity: 1,
      locked: false,
      visible: true,
      childIds: [...sg.nodes.map((n) => idMap.get(n)!), ...sg.children.map((child) => groupIds.get(child)!)],
      name: sg.label,
      label: sg.label,
      labelColor: 'auto',
      labelPosition: 'top',
      showBackground: true,
      backgroundColor: SUBGRAPH_FILL,
      backgroundPadding: box.padding,
      borderColor: SUBGRAPH_BORDER,
      borderWidth: 1,
      cornerRadius: 8,
    } as Shape);
  };
  root.children.forEach(addGroup);

  // An edge's end: a node, or for a subgraph, the node it holds nearest the
  // edge's other end (a group has no anchors of its own).
  const centreOf = (id: string): Point | undefined => {
    const sg = endpointSubgraph(id);
    if (!sg) return positions.get(id);
    const box = layout.boxes.get(clusterKey.get(sg)!);
    return box ? { x: box.cx, y: box.cy } : undefined;
  };
  const nodeAt = (id: string, toward: Point): string | undefined => {
    const sg = endpointSubgraph(id);
    if (!sg) return positions.has(id) ? id : undefined;
    let nearest: string | undefined;
    let best = Infinity;
    for (const held of holds.get(sg)!) {
      const p = positions.get(held);
      if (!p) continue; // a subgraph inside
      const d = (p.x - toward.x) ** 2 + (p.y - toward.y) ** 2;
      if (d < best) {
        best = d;
        nearest = held;
      }
    }
    return nearest;
  };
  let toSubgraph = 0;
  let intoOwnSubgraph = 0;

  // Edges → connectors, hitched to the boundary anchor facing the other node.
  for (const edge of edges) {
    const fromCentre = centreOf(edge.from);
    const toCentre = centreOf(edge.to);
    if (!fromCentre || !toCentre) continue;
    const from = nodeAt(edge.from, toCentre);
    const to = nodeAt(edge.to, fromCentre);
    if (!from || !to) continue;
    if (from !== edge.from || to !== edge.to) toSubgraph++;
    if (from === to && edge.from !== edge.to) {
      intoOwnSubgraph++; // a node joined to the subgraph it's in: nothing to draw
      continue;
    }

    const startId = idMap.get(from);
    const endId = idMap.get(to);
    const startPos = positions.get(from);
    const endPos = positions.get(to);
    if (!startId || !endId || !startPos || !endPos) continue;

    const startBox: AnchorBox = { cx: startPos.x, cy: startPos.y, ...sizes.get(from)! };
    const endBox: AnchorBox = { cx: endPos.x, cy: endPos.y, ...sizes.get(to)! };

    shapes.push({
      ...DEFAULT_CONNECTOR,
      id: nanoid(),
      type: 'connector',
      x: startPos.x, y: startPos.y, x2: endPos.x, y2: endPos.y,
      rotation: 0, opacity: 1, locked: false, visible: true,
      strokeWidth: edge.thick ? 3 : DEFAULT_CONNECTOR.strokeWidth,
      lineStyle: edge.dashed ? 'dashed' : 'solid',
      // The styles are what's drawn (they win over the flags), so both follow the edge.
      startArrow: edge.startArrow,
      endArrow: edge.endArrow,
      startArrowStyle: edge.startArrow ? 'triangle' : 'none',
      endArrowStyle: edge.endArrow ? 'triangle' : 'none',
      startShapeId: startId,
      startAnchor: nearestEdgeAnchor(startBox, endPos),
      endShapeId: endId,
      endAnchor: nearestEdgeAnchor(endBox, startPos),
      // Mermaid has no edge geometry of its own; route orthogonally around the
      // laid-out nodes so the import pipeline's rebuildAllConnectorRoutes()
      // produces clean right-angle paths (JP-305) instead of straight lines
      // slicing through intervening shapes.
      routingMode: 'orthogonal',
      ...(edge.label ? { label: edge.label } : {}),
    } as Shape);
  }

  if (plainEnds > 0) {
    warnings.push({
      kind: 'edge-end',
      detail: `${plainEnds} circle or cross edge end(s) drawn plain`,
      count: plainEnds,
      note: true,
    });
  }
  if (toSubgraph > intoOwnSubgraph) {
    warnings.push({
      kind: 'subgraph-edge',
      detail: `${toSubgraph - intoOwnSubgraph} edge(s) to a subgraph attach to its node nearest the other end`,
      count: toSubgraph - intoOwnSubgraph,
      note: true,
    });
  }
  if (intoOwnSubgraph > 0) {
    warnings.push({
      kind: 'subgraph-edge-inside',
      detail: `${intoOwnSubgraph} edge(s) joining a node to the subgraph it's in left out`,
      count: intoOwnSubgraph,
    });
  }

  return { shapes, warnings };
}

const MERMAID_HEADER =
  /^\s*(?:```(?:mermaid)?\s*)?(?:---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n\s*)?(?:%%\{.*?\}%%\s*)?(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|mindmap|gitGraph)\b/i;

export const mermaidAdapter: ImportAdapter = {
  id: 'mermaid',
  label: 'Mermaid',
  canImport: (raw) => MERMAID_HEADER.test(raw),
  import: async (raw) => importMermaid(raw),
};
