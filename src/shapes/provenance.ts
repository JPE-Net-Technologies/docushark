/**
 * Write provenance on a shape. The relay stamps every shape an MCP agent adds
 * or changes with `provenance: { source: 'mcp', at }` (epoch milliseconds, the
 * relay's clock). Shapes are stored whole, so the stamp stays through people's
 * edits; the canvas highlights recent agent changes from it (DSK-14). A copy a
 * person makes (paste, a duplicated page, a library shape) is their own shape,
 * so copies drop it.
 */
import type { Shape } from './Shape';

export interface ShapeProvenance {
  /** Who wrote the shape: 'mcp' for an agent over MCP. */
  source: string;
  /** When, in epoch milliseconds. */
  at: number;
}

/** A shape's write provenance, if it has a well-formed one. */
export function provenanceOf(shape: object): ShapeProvenance | null {
  const p = (shape as { provenance?: unknown }).provenance;
  if (!p || typeof p !== 'object') return null;
  const { source, at } = p as { source?: unknown; at?: unknown };
  return typeof source === 'string' && typeof at === 'number' && Number.isFinite(at) ? { source, at } : null;
}

/** The time of the agent write on `shape`, or null when no agent wrote it. */
export function agentWriteAt(shape: object): number | null {
  const p = provenanceOf(shape);
  return p && p.source === 'mcp' ? p.at : null;
}

/** `copy` without write provenance: for a copy a person makes. Changes `copy` in place and returns it. */
export function dropProvenance<T extends Shape>(copy: T): T {
  delete (copy as { provenance?: unknown }).provenance;
  return copy;
}
