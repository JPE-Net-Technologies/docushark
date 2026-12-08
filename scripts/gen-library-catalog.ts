/**
 * Generate the library-shape catalogue the relay embeds (DSK-237): every
 * library shape an agent may create with `kind: "library"` over MCP, with its
 * name, category, default size and the settings (custom properties) it takes,
 * read from the editor's own definitions so the relay and editor can't drift.
 *
 * Only shapes the production editor draws go in (readers before writers): an
 * agent's shape must not be a placeholder to the person reading it. New ones
 * wait in `NOT_IN_PRODUCTION_YET`.
 *
 * Run: bun run scripts/gen-library-catalog.ts. The drift test
 * (gen-library-catalog.test.ts) fails when the committed file is stale.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LibraryShapeDefinition } from '../src/shapes/library/ShapeLibraryTypes';
import { Vec2 } from '../src/math/Vec2';
import { flowchartShapes } from '../src/shapes/library/flowchartShapes';
import { umlUseCaseShapes } from '../src/shapes/library/umlUseCaseShapes';
import { erdShapes } from '../src/shapes/library/erdShapes';
import { umlClassShapes } from '../src/shapes/library/umlClassShapes';
import { sequenceDiagramShapes } from '../src/shapes/library/sequenceDiagramShapes';
import { activityDiagramShapes } from '../src/shapes/library/activityDiagramShapes';
import { basicShapes } from '../src/shapes/library/basicShapes';
import { frameShape } from '../src/shapes/library/frameShape';

const CUSTOM = 'customProperties.';

export interface CatalogProp {
  key: string;
  type: 'number' | 'string' | 'color' | 'boolean' | 'select';
  min?: number;
  max?: number;
  options?: string[];
}

export interface CatalogShape {
  type: string;
  name: string;
  category: string;
  width: number;
  height: number;
  description?: string;
  props: CatalogProp[];
  /** A new shape of this type as the editor makes it, less its id and position. */
  defaults: Record<string, unknown>;
}

export interface LibraryCatalog {
  count: number;
  shapes: CatalogShape[];
}

/** The libraries in the catalogue: the ones the production editor reads. */
export const CATALOG_LIBRARIES: LibraryShapeDefinition[][] = [
  flowchartShapes,
  umlUseCaseShapes,
  erdShapes,
  umlClassShapes,
  sequenceDiagramShapes,
  activityDiagramShapes,
  basicShapes,
  [frameShape],
];

/** Shapes the production editor doesn't draw yet. Take one out once it does, and generate again. */
const NOT_IN_PRODUCTION_YET = new Set(['trapezoid', 'queue']);

type CreateHandler = typeof import('../src/shapes/library/LibraryShapeHandler').createShapeHandler;

/** A new shape of `def`'s type as the editor makes it, without id or position. */
function defaultsOf(def: LibraryShapeDefinition, createShapeHandler: CreateHandler): Record<string, unknown> {
  const made = createShapeHandler(def).create(new Vec2(0, 0), 'catalog') as unknown as Record<string, unknown>;
  const { id: _id, x: _x, y: _y, ...rest } = made;
  return JSON.parse(JSON.stringify(rest)) as Record<string, unknown>;
}

function entry(def: LibraryShapeDefinition, createShapeHandler: CreateHandler): CatalogShape {
  const props: CatalogProp[] = [];
  for (const p of def.metadata.properties) {
    if (!p.key.startsWith(CUSTOM)) continue;
    const prop: CatalogProp = { key: p.key.slice(CUSTOM.length), type: p.type === 'slider' ? 'number' : p.type };
    if (typeof p.min === 'number') prop.min = p.min;
    if (typeof p.max === 'number') prop.max = p.max;
    if (p.options) prop.options = p.options.map((o) => o.value);
    props.push(prop);
  }
  const shape: CatalogShape = {
    type: def.type,
    name: def.metadata.name,
    category: def.metadata.category,
    width: def.metadata.defaultWidth,
    height: def.metadata.defaultHeight,
    props,
    defaults: defaultsOf(def, createShapeHandler),
  };
  if (def.metadata.description) shape.description = def.metadata.description;
  return shape;
}

export async function buildLibraryCatalog(): Promise<LibraryCatalog> {
  // The handler's imports read Vite's build-time desktop flag; a script is never the desktop app.
  const g = globalThis as { __IS_TAURI__?: boolean };
  if (g.__IS_TAURI__ === undefined) g.__IS_TAURI__ = false;
  const { createShapeHandler } = await import('../src/shapes/library/LibraryShapeHandler');
  const shapes = CATALOG_LIBRARIES.flat()
    .filter((def) => !NOT_IN_PRODUCTION_YET.has(def.type))
    .map((def) => entry(def, createShapeHandler));
  return { count: shapes.length, shapes };
}

export const LIBRARY_CATALOG_PATH = join(process.cwd(), 'relay/src/mcp/library/catalog.json');

if (import.meta.main) {
  const catalog = await buildLibraryCatalog();
  mkdirSync(join(process.cwd(), 'relay/src/mcp/library'), { recursive: true });
  writeFileSync(LIBRARY_CATALOG_PATH, `${JSON.stringify(catalog, null, 1)}\n`);
  console.log(`Wrote ${catalog.count} library shapes → ${LIBRARY_CATALOG_PATH}`);
}
