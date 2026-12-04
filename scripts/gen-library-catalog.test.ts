/**
 * Drift guard (DSK-237): the committed `relay/src/mcp/library/catalog.json`
 * the relay embeds must match a fresh generation from the editor's library
 * definitions. If this fails, a library shape changed without regenerating:
 * run `bun run scripts/gen-library-catalog.ts`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildLibraryCatalog, LIBRARY_CATALOG_PATH, type LibraryCatalog } from './gen-library-catalog';

describe('library catalogue', () => {
  it('committed relay catalogue matches the editor definitions', async () => {
    const committed = JSON.parse(readFileSync(LIBRARY_CATALOG_PATH, 'utf8')) as LibraryCatalog;
    expect(committed).toEqual(await buildLibraryCatalog());
  });

  it('holds the libraries the production editor reads, basic shapes and frames included, each with a size', async () => {
    const { shapes } = await buildLibraryCatalog();
    const types = new Set(shapes.map((s) => s.type));
    expect(types.has('diamond') || types.has('decision')).toBe(true);
    for (const basic of ['polygon', 'star', 'block-arrow', 'callout', 'cylinder', 'cloud', 'sticky-note', 'frame']) {
      expect(types.has(basic), basic).toBe(true);
    }
    expect(types.size).toBe(shapes.length);
    for (const s of shapes) expect(s.width > 0 && s.height > 0).toBe(true);
  });
});
