/**
 * drawio / diagrams.net (`.drawio`, mxGraph XML) import adapter (JP-86).
 *
 * Parses the uncompressed `mxGraphModel`: `<mxCell vertex="1">` → primitives,
 * `<mxCell edge="1" source=… target=…>` → connectors. A cell's `style` is a
 * `;`-delimited string whose leading bare token (if any) is the shape *kind*
 * (`rhombus`, `ellipse`, …; absent ⇒ rectangle); the rest are `key=value`.
 * Geometry `x,y` is the TOP-LEFT corner — DocuShark box shapes are
 * centre-anchored, so they're recentred (as in the Excalidraw adapter).
 *
 * Bound edges carry no explicit endpoint geometry, so each end hitches to the
 * boundary anchor facing the *other* bound node's centre, via the shared
 * `connectorBinding` helper (JP-196) — no more centre-to-centre arrows.
 *
 * Phase 1 scope: the core flowchart/box primitives + bound edges of a single
 * page. Deliberately reported (never silently dropped), pending follow-up
 * slices: stencil → icon resolution (`shape=mxgraph.*` currently becomes a
 * labelled box), multi-page → grouping (only the first page is imported), and
 * compressed (deflate) diagram payloads.
 */

import { nanoid } from 'nanoid';
import type { ImportAdapter, ImportResult, ImportWarning } from '../ImportAdapter';
import type { Shape } from '../../Shape';
import {
  DEFAULT_RECTANGLE,
  DEFAULT_ELLIPSE,
  DEFAULT_TEXT,
  DEFAULT_CONNECTOR,
  DEFAULT_LIBRARY_SHAPE,
} from '../../Shape';
import { BOXES, drawioLibraryShape, ELLIPSES } from './drawioShapes';
import { importedLabelColor } from './importedLabelColor';
import { nearestEdgeAnchor, boxFromTopLeft } from '../connectorBinding';
import { matchIconId, providerCategory } from '../resolveIcon';
import type { IconCategory, IconMetadata } from '../../../storage/IconTypes';
import { useIconLibraryStore } from '../../../store/iconLibraryStore';

/** A drawio cell flattened to the fields we read (handles `<object>` wrappers). */
interface DioCell {
  id: string;
  value: string;
  style: string;
  vertex: boolean;
  edge: boolean;
  source: string | null;
  target: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ParsedStyle {
  /** Leading bare token (no `=`), e.g. `rhombus` / `ellipse` — the shape kind. */
  kind: string | null;
  props: Record<string, string>;
}

/** Parse an mxGraph `style` string into its leading kind + `key=value` props. */
function parseStyle(style: string): ParsedStyle {
  let kind: string | null = null;
  const props: Record<string, string> = {};
  for (const token of style.split(';')) {
    if (!token) continue;
    const eq = token.indexOf('=');
    if (eq === -1) {
      if (kind === null) kind = token; // first bare flag = the shape kind
    } else {
      props[token.slice(0, eq)] = token.slice(eq + 1);
    }
  }
  return { kind, props };
}

/**
 * Resolve a stencil's icon hint + provider from a parsed style. drawio names
 * an icon-bearing shape via `shape=mxgraph.<provider>.<leaf>` or, for the boxed
 * "resource icon" form, `resIcon=mxgraph.<provider>.<leaf>`. Returns the catalog
 * category + a human query (`lambda` / `compute engine`) for `matchIconId`.
 */
function parseStencil(
  parsed: ParsedStyle
): { category: IconCategory; query: string } | null {
  const hint =
    parsed.props['resIcon'] ||
    parsed.props['shape'] ||
    (parsed.kind?.startsWith('mxgraph.') ? parsed.kind : undefined);
  if (!hint) return null;
  const m = /^mxgraph\.([a-z0-9]+)\.(.+)$/i.exec(hint);
  if (!m) return null;
  const category = providerCategory(m[1]!);
  if (!category) return null;
  return { category, query: m[2]!.replace(/[._]/g, ' ') };
}

/**
 * A drawio colour: none when there isn't one (`none`, or `default`, the app's
 * own), the light one of a `light-dark(…)` pair, or the value as it is.
 */
function colorOrNull(c: string | undefined): string | null {
  const light = /^light-dark\(\s*((?:[^,(]|\([^)]*\))+?)\s*,/.exec(c ?? '')?.[1];
  const color = light ?? c;
  return !color || color === 'none' || color === 'default' ? null : color;
}

/**
 * Decode an mxGraph label to plain text: the value is HTML (`Decis<span…>ion
 * 2</span>` after XML entity-decoding), so render it and read `textContent`.
 */
function stripHtmlLabel(value: string): string {
  if (!value) return '';
  if (typeof DOMParser === 'undefined') return value.replace(/<[^>]*>/g, '').trim();
  const doc = new DOMParser().parseFromString(value, 'text/html');
  return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
}

const num = (v: string | null, fallback = 0): number => {
  const n = v === null ? NaN : parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Flatten `<mxCell>` and `<object>`/`<UserObject>`-wrapped cells under `root`. */
function collectCells(root: Element): DioCell[] {
  const cells: DioCell[] = [];
  for (const child of Array.from(root.children)) {
    const tag = child.tagName.toLowerCase();
    let id: string | null;
    let value: string;
    let mxc: Element | null;
    if (tag === 'mxcell') {
      id = child.getAttribute('id');
      value = child.getAttribute('value') ?? '';
      mxc = child;
    } else if (tag === 'object' || tag === 'userobject') {
      // Wrapper carries the id + label; the inner mxCell carries style/geometry.
      id = child.getAttribute('id');
      value = child.getAttribute('label') ?? '';
      mxc = child.querySelector('mxCell');
    } else {
      continue;
    }
    if (!id || !mxc) continue;

    const geom = mxc.querySelector('mxGeometry');
    cells.push({
      id,
      value,
      style: mxc.getAttribute('style') ?? '',
      vertex: mxc.getAttribute('vertex') === '1',
      edge: mxc.getAttribute('edge') === '1',
      source: mxc.getAttribute('source'),
      target: mxc.getAttribute('target'),
      x: num(geom?.getAttribute('x') ?? null),
      y: num(geom?.getAttribute('y') ?? null),
      width: num(geom?.getAttribute('width') ?? null),
      height: num(geom?.getAttribute('height') ?? null),
    });
  }
  return cells;
}

/** Common centre-anchored base shared by box primitives. */
function boxBase(cell: DioCell) {
  return {
    id: nanoid(),
    x: cell.x + cell.width / 2,
    y: cell.y + cell.height / 2,
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
  };
}

async function importDrawio(raw: string): Promise<ImportResult> {
  const shapes: Shape[] = [];
  const warnings: ImportWarning[] = [];

  if (typeof DOMParser === 'undefined') {
    return { shapes, warnings: [{ kind: 'parse', detail: 'XML parsing unavailable in this environment' }] };
  }
  const doc = new DOMParser().parseFromString(raw, 'application/xml');
  if (doc.querySelector('parsererror')) {
    return { shapes, warnings: [{ kind: 'parse', detail: 'not a valid drawio/XML document' }] };
  }

  const model = doc.querySelector('mxGraphModel');
  const root = model?.querySelector('root');
  if (!root) {
    // No inline model usually means a compressed (deflate+base64) <diagram> body.
    const compressed = doc.querySelector('diagram');
    const detail = compressed
      ? 'compressed drawio payload not yet supported — re-export with "Uncompressed" in drawio'
      : 'no <mxGraphModel> found';
    return { shapes, warnings: [{ kind: 'unsupported-compressed', detail }] };
  }

  const pageCount = doc.querySelectorAll('diagram').length;
  if (pageCount > 1) {
    warnings.push({
      kind: 'multi-page',
      detail: `only the first of ${pageCount} pages imported (multi-page grouping is a follow-up)`,
      count: pageCount - 1,
    });
  }

  const cells = collectCells(root);
  const idMap = new Map<string, string>(); // drawio cell id → DocuShark shape id
  const cellById = new Map(cells.map((c) => [c.id, c]));
  const unsupported = new Map<string, number>();

  // Pre-load the cloud-icon categories the stencils need, so the per-cell
  // resolve in Pass A is synchronous. Best-effort: a catalog load failure just
  // leaves a stencil as a labelled box.
  const iconsByCat = new Map<IconCategory, IconMetadata[]>();
  const neededCats = new Set<IconCategory>();
  for (const cell of cells) {
    if (!cell.vertex) continue;
    const stencil = parseStencil(parseStyle(cell.style));
    if (stencil) neededCats.add(stencil.category);
  }
  if (neededCats.size > 0) {
    const store = useIconLibraryStore.getState();
    await Promise.all(
      Array.from(neededCats).map(async (cat) => {
        try {
          await store.loadCategory(cat);
          iconsByCat.set(cat, store.getIconsByCategory(cat));
        } catch {
          iconsByCat.set(cat, []);
        }
      })
    );
  }

  // Pass A: vertices → primitives.
  for (const cell of cells) {
    if (!cell.vertex) continue;
    const { kind, props } = parseStyle(cell.style);
    const fill = colorOrNull(props['fillColor']);
    const outline = props['strokeColor'];
    const stroke = !outline || outline === 'default' ? DEFAULT_RECTANGLE.stroke : colorOrNull(outline);
    const fontColor = colorOrNull(props['fontColor']);
    const labelOn = (color: string | null) => (fontColor ? { labelColor: fontColor } : importedLabelColor(color));
    const label = stripHtmlLabel(cell.value);
    const base = boxBase(cell);

    // `shape=` names the shape; without one, the style's first word does.
    const name = props['shape'] ?? kind;
    const library = kind === 'text' ? null : drawioLibraryShape(name, props);

    // A stencil (`shape=mxgraph.*`) or any kind we don't model yet still imports
    // as a labelled box so nothing is lost — icon resolution is a follow-up.
    const isStencil = !BOXES.has(name ?? '') && (kind?.startsWith('mxgraph.') || !!props['shape']);

    if (library) {
      idMap.set(cell.id, base.id);
      shapes.push({
        ...DEFAULT_LIBRARY_SHAPE, ...base, ...library,
        width: cell.width, height: cell.height,
        // An arrow turned by hand points where it was turned to.
        ...(library.type === 'block-arrow' ? { rotation: (num(props['rotation'] ?? null) * Math.PI) / 180 } : {}),
        // Less of it is label than the box is: smaller text beats missing words.
        fill, stroke, ...labelOn(fill), label, labelOverflow: 'squeeze-into',
      } as Shape);
    } else if (ELLIPSES.has(name ?? '') || kind === 'ellipse') {
      idMap.set(cell.id, base.id);
      shapes.push({
        ...DEFAULT_ELLIPSE, ...base, type: 'ellipse',
        radiusX: cell.width / 2, radiusY: cell.height / 2,
        fill, stroke, ...labelOn(fill), label,
      } as Shape);
    } else if (kind === 'text') {
      idMap.set(cell.id, base.id);
      shapes.push({
        ...DEFAULT_TEXT, ...base, type: 'text',
        width: cell.width, height: cell.height,
        text: label, ...(fontColor ? { fill: fontColor } : {}),
      } as Shape);
    } else {
      idMap.set(cell.id, base.id);
      // A stencil that resolves to a catalog icon → icon-in-container (no box
      // chrome). Otherwise fall back to a labelled box and report it.
      const stencil = isStencil ? parseStencil({ kind, props }) : null;
      const iconId = stencil ? matchIconId(stencil.query, iconsByCat.get(stencil.category) ?? []) : null;
      if (iconId) {
        shapes.push({
          ...DEFAULT_RECTANGLE, ...base, type: 'rectangle',
          width: cell.width, height: cell.height,
          cornerRadius: 0, fill: null, stroke: null,
          iconId, iconDisplayMode: 'icon-only',
          ...labelOn(null), label,
        } as Shape);
      } else {
        if (isStencil) unsupported.set('stencil', (unsupported.get('stencil') ?? 0) + 1);
        else if (kind) unsupported.set(kind, (unsupported.get(kind) ?? 0) + 1);
        shapes.push({
          ...DEFAULT_RECTANGLE, ...base, type: 'rectangle',
          width: cell.width, height: cell.height,
          cornerRadius: props['rounded'] === '1' ? 12 : 0,
          fill, stroke, ...labelOn(fill), label,
        } as Shape);
      }
    }
  }

  // Pass B: edges → connectors, hitched to edge anchors via the shared helper.
  for (const cell of cells) {
    if (!cell.edge) continue;
    const { props } = parseStyle(cell.style);
    const startEl = cell.source ? cellById.get(cell.source) : undefined;
    const endEl = cell.target ? cellById.get(cell.target) : undefined;
    const startId = startEl ? idMap.get(startEl.id) : undefined;
    const endId = endEl ? idMap.get(endEl.id) : undefined;

    const startCenter = startEl ? { x: startEl.x + startEl.width / 2, y: startEl.y + startEl.height / 2 } : undefined;
    const endCenter = endEl ? { x: endEl.x + endEl.width / 2, y: endEl.y + endEl.height / 2 } : undefined;

    // No explicit edge points in drawio: hitch toward the other node's centre.
    const startAnchor =
      startId && startEl && endCenter
        ? nearestEdgeAnchor(boxFromTopLeft(startEl.x, startEl.y, startEl.width, startEl.height), endCenter)
        : undefined;
    const endAnchor =
      endId && endEl && startCenter
        ? nearestEdgeAnchor(boxFromTopLeft(endEl.x, endEl.y, endEl.width, endEl.height), startCenter)
        : undefined;

    if (!startId && !endId && !startCenter && !endCenter) {
      // Fully dangling edge (no bindings, no geometry) — nothing to anchor to.
      unsupported.set('dangling-edge', (unsupported.get('dangling-edge') ?? 0) + 1);
      continue;
    }

    // drawio's default edge has an end arrow and no start arrow.
    const hasStartArrow = !!props['startArrow'] && props['startArrow'] !== 'none';
    const hasEndArrow = props['endArrow'] !== 'none';

    shapes.push({
      ...DEFAULT_CONNECTOR,
      id: nanoid(),
      type: 'connector',
      x: startCenter?.x ?? 0,
      y: startCenter?.y ?? 0,
      x2: endCenter?.x ?? 0,
      y2: endCenter?.y ?? 0,
      rotation: 0,
      opacity: 1,
      locked: false,
      visible: true,
      stroke: colorOrNull(props['strokeColor']) ?? DEFAULT_CONNECTOR.stroke,
      strokeWidth: num(props['strokeWidth'] ?? null, DEFAULT_CONNECTOR.strokeWidth),
      startArrow: hasStartArrow,
      endArrow: hasEndArrow,
      // We don't parse drawio's explicit edge waypoints, so today these render
      // as straight lines through any shapes between the endpoints. Route them
      // orthogonally instead (JP-305) — the import pipeline's
      // rebuildAllConnectorRoutes() computes obstacle-avoiding paths.
      routingMode: 'orthogonal',
      ...(stripHtmlLabel(cell.value) ? { label: stripHtmlLabel(cell.value) } : {}),
      ...(startId ? { startShapeId: startId } : {}),
      ...(startAnchor ? { startAnchor } : {}),
      ...(endId ? { endShapeId: endId } : {}),
      ...(endAnchor ? { endAnchor } : {}),
    } as Shape);
  }

  for (const [kind, count] of unsupported) {
    const detail =
      kind === 'stencil'
        ? `${count} stencil shape(s) had no matching catalog icon — imported as labelled boxes`
        : kind === 'dangling-edge'
          ? `${count} edge(s) with no endpoints skipped`
          : `${count} unsupported "${kind}" shape(s) imported as boxes`;
    warnings.push({ kind, detail, count });
  }

  return { shapes, warnings };
}

export const drawioAdapter: ImportAdapter = {
  id: 'drawio',
  label: 'drawio',
  canImport: (raw) => /<mxGraphModel|<mxfile|host="app\.diagrams\.net"/.test(raw),
  import: importDrawio,
};
