/**
 * Mermaid `stateDiagram` / `stateDiagram-v2` import. States become rounded
 * boxes (a description under the name), `[*]` the activity library's initial
 * and final nodes, a composite state a group holding its states, `<<choice>>`
 * a small diamond and `<<fork>>` / `<<join>>` a bar; transitions become
 * connectors with their labels. The diagram is read into the flowchart's model
 * and drawn by the same code, so nesting, layout and groups behave as they do
 * for subgraphs. Notes and concurrent regions are reported, never dropped
 * silently.
 */
import type { ImportResult, ImportWarning } from '../ImportAdapter';
import type { GraphDirection } from '../layoutGraph';
import { activityFinalShape, activityForkJoinShape, activityInitialShape } from '../../library/activityDiagramShapes';
import type { ClassStyle, FlowModel, MerEdge, MerNode, MerSubgraph } from './mermaidAdapter';

/** What the state importer needs from the flowchart's code (passed in, so the modules don't import each other). */
export interface FlowchartTools {
  buildFlowchart: (model: FlowModel) => ImportResult;
  parseClassStyle: (style: string) => ClassStyle;
}

const NAME = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
const END = `(${NAME}|\\[\\*\\])`;
const CLASSED = `(?::::(\\w+))?`;
const TRANSITION = new RegExp(`^${END}${CLASSED}\\s*-->\\s*${END}${CLASSED}\\s*(?::\\s*(.*))?$`);
const DESCRIBED_AS = new RegExp(`^state\\s+"([^"]*)"\\s+as\\s+(${NAME})\\s*(\\{)?$`);
const COMPOSITE = new RegExp(`^state\\s+(${NAME})\\s*\\{$`);
const PSEUDO = new RegExp(`^state\\s+(${NAME})\\s*<<\\s*(choice|fork|join)\\s*>>$`, 'i');
const DESCRIPTION = new RegExp(`^(${NAME})\\s*:\\s*(.*)$`);
const BARE = new RegExp(`^(${NAME})${CLASSED}$`);
const NOTE_LINE = new RegExp(`^note\\s+(?:left|right)\\s+of\\s+${NAME}\\s*:`, 'i');
const NOTE_BLOCK = new RegExp(`^note\\s+(?:left|right)\\s+of\\s+${NAME}\\s*$`, 'i');
const DIRECTION = /^direction\s+(TB|TD|BT|LR|RL)$/i;
const IGNORED = /^(?:hide\s+empty\s+description|scale\s+\d+.*|accTitle\s*:.*|accDescr\s*[:{].*)$/i;

const toDirection = (token: string): GraphDirection => {
  const t = token.toUpperCase();
  return t === 'TD' ? 'TB' : (t as GraphDirection);
};

/** A scope: the diagram itself, or a composite state. */
interface Scope {
  sg: MerSubgraph;
  start?: string;
  end?: string;
}

export function importMermaidState(lines: string[], tools: FlowchartTools): ImportResult {
  const warnings: ImportWarning[] = [];
  const nodes = new Map<string, MerNode>();
  const edges: MerEdge[] = [];
  const classStyles = new Map<string, ClassStyle>();
  const root: MerSubgraph = { id: '', label: '', mentions: [], nodes: [], children: [] };
  const subgraphs: MerSubgraph[] = [];
  const composites = new Map<string, MerSubgraph>();
  const parentOf = new Map<MerSubgraph, MerSubgraph>();
  const stack: Scope[] = [{ sg: root }];
  /** A state's display name (`state "Name" as id`) and its description lines. */
  const titles = new Map<string, string>();
  const descriptions = new Map<string, string[]>();
  const classOf = new Map<string, string>();
  let direction: GraphDirection = 'TB';
  let notes = 0;
  let concurrent = 0;
  let unread = 0;
  let starts = 0;

  const scope = () => stack[stack.length - 1]!;
  /** A state, created in the scope it's first mentioned in. */
  const state = (id: string): string => {
    if (composites.has(id)) return id;
    if (!nodes.has(id)) {
      nodes.set(id, { id, label: id, shape: 'rounded', defined: true });
      scope().sg.nodes.push(id);
    }
    return id;
  };
  /** `[*]` as a transition's source is its scope's start; as its target, its end. */
  const pseudoEnd = (asSource: boolean): string => {
    const here = scope();
    const key = asSource ? 'start' : 'end';
    const existing = here[key];
    if (existing) return existing;
    const id = `\u0000${key}-${starts++}`;
    const def = asSource ? activityInitialShape : activityFinalShape;
    nodes.set(id, {
      id,
      label: '',
      shape: 'ellipse',
      defined: true,
      library: { type: def.type, width: def.metadata.defaultWidth ?? 20, height: def.metadata.defaultHeight ?? 20 },
    });
    here.sg.nodes.push(id);
    here[key] = id;
    return id;
  };
  const end = (token: string, asSource: boolean) => (token === '[*]' ? pseudoEnd(asSource) : state(token));

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    let m: RegExpExecArray | null;
    if (IGNORED.test(line)) continue;
    if ((m = DIRECTION.exec(line))) {
      if (stack.length === 1) direction = toDirection(m[1]!);
      else scope().sg.direction = toDirection(m[1]!);
    } else if ((m = TRANSITION.exec(line))) {
      const from = end(m[1]!, true);
      const to = end(m[3]!, false);
      if (m[2]) classOf.set(from, m[2]);
      if (m[4]) classOf.set(to, m[4]);
      const label = m[5]?.trim();
      edges.push({ from, to, ...(label ? { label } : {}), dashed: false, thick: false, startArrow: false, endArrow: true });
    } else if ((m = DESCRIBED_AS.exec(line))) {
      const id = m[2]!;
      titles.set(id, m[1]!);
      if (m[3]) openComposite(id);
      else state(id);
    } else if ((m = COMPOSITE.exec(line))) {
      openComposite(m[1]!);
    } else if (line === '}') {
      if (stack.length > 1) stack.pop();
    } else if ((m = PSEUDO.exec(line))) {
      const id = state(m[1]!);
      const node = nodes.get(id)!;
      if (m[2]!.toLowerCase() === 'choice') {
        node.library = { type: 'diamond', width: 36, height: 36 };
      } else {
        const across = direction === 'TB' || direction === 'BT';
        node.library = { type: activityForkJoinShape.type, width: across ? 80 : 8, height: across ? 8 : 80 };
      }
    } else if ((m = NOTE_LINE.exec(line))) {
      notes++;
    } else if (NOTE_BLOCK.test(line)) {
      notes++;
      while (i + 1 < lines.length && !/^end\s+note$/i.test(lines[i + 1]!)) i++;
      i++; // `end note`
    } else if (line === '--') {
      concurrent++;
    } else if ((m = /^classDef\s+(\w+)\s+(.+)$/i.exec(line))) {
      classStyles.set(m[1]!, tools.parseClassStyle(m[2]!));
    } else if ((m = /^class\s+([\w,\s]+?)\s+(\w+)$/i.exec(line))) {
      for (const id of m[1]!.split(',').map((s) => s.trim()).filter(Boolean)) classOf.set(state(id), m[2]!);
    } else if ((m = DESCRIPTION.exec(line))) {
      const id = state(m[1]!);
      const text = m[2]!.trim();
      if (text) descriptions.set(id, [...(descriptions.get(id) ?? []), text]);
    } else if ((m = BARE.exec(line))) {
      const id = state(m[1]!);
      if (m[2]) classOf.set(id, m[2]);
    } else {
      unread++;
    }
  }

  function openComposite(id: string) {
    let sg = composites.get(id);
    if (!sg) {
      // Named in a transition before it was opened: it's the composite, not a state.
      if (nodes.delete(id)) for (const s of [root, ...subgraphs]) s.nodes = s.nodes.filter((n) => n !== id);
      sg = { id, label: id, mentions: [], nodes: [], children: [] };
      composites.set(id, sg);
      subgraphs.push(sg);
      parentOf.set(sg, scope().sg);
      scope().sg.children.push(sg);
    }
    stack.push({ sg });
  }

  // A composite holding no states draws no group: it's a plain state, so its transitions stay.
  const holdsAnything = (sg: MerSubgraph): boolean => sg.nodes.length > 0 || sg.children.some(holdsAnything);
  for (const [id, sg] of [...composites].reverse()) {
    if (holdsAnything(sg)) continue;
    const parent = parentOf.get(sg)!;
    parent.children = parent.children.filter((c) => c !== sg);
    subgraphs.splice(subgraphs.indexOf(sg), 1);
    composites.delete(id);
    nodes.set(id, { id, label: id, shape: 'rounded', defined: true });
    parent.nodes.push(id);
  }

  for (const node of nodes.values()) {
    if (node.library) continue;
    const title = titles.get(node.id) ?? node.id;
    node.label = [title, ...(descriptions.get(node.id) ?? [])].join('\n');
    const cls = classOf.get(node.id);
    if (cls) node.className = cls;
  }
  for (const [id, sg] of composites) sg.label = titles.get(id) ?? id;

  if (nodes.size === 0) {
    return { shapes: [], warnings: [{ kind: 'parse', detail: 'no states found' }] };
  }

  const built = tools.buildFlowchart({ direction, nodes, edges, root, subgraphs, classStyles, plainEnds: 0, warnings });
  const reported: ImportWarning[] = (built.warnings ?? []).map((w) => ({
    ...w,
    detail: w.detail.replace(/subgraph/g, 'composite state'),
  }));
  if (notes > 0) reported.push({ kind: 'state-note', detail: `${notes} note(s) not drawn`, count: notes });
  if (concurrent > 0) {
    reported.push({
      kind: 'state-concurrent',
      detail: `${concurrent} concurrent region divider(s) not drawn: their states share one composite`,
      count: concurrent,
    });
  }
  if (unread > 0) reported.push({ kind: 'state-unread', detail: `${unread} line(s) not understood`, count: unread });
  return {
    shapes: built.shapes,
    warnings: reported,
    libraryDefs: [activityInitialShape, activityFinalShape, activityForkJoinShape],
  };
}
