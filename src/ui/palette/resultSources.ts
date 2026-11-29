/**
 * What the command palette finds besides commands (DSK-263): documents, the
 * open document's pages, and whatever registers next.
 *
 * Commands come from the command registry (`registerCommandSource` contributes
 * to it); everything else is a result source. A source answers a typed query
 * with results that say how they matched, and the palette draws each source's
 * results as one run under its heading. Nothing shows from a source until a
 * query is typed: an empty query shows recent commands only.
 *
 * Runs are ordered by their best match: a name that contains the query beats
 * one that only has its letters in order (fuzzyMatch's fallback), so a page
 * called "Flow" outranks a dozen commands that happen to spell f, l, o, w.
 * Ties keep commands first, then the sources by `rank`.
 */

import type { ReactNode } from 'react';
import { fuzzyMatch } from '../../engine/CommandRegistry';

/** How well a result matched: 2 when its name contains the query, 1 for its letters in order. */
export type MatchStrength = 1 | 2;

export interface PaletteResultItem {
  /** Unique within its source. */
  id: string;
  label: string;
  icon: ReactNode;
  /** A word after the label, such as "Local" or "Diagram". */
  meta?: string | undefined;
  strength: MatchStrength;
  /** fuzzyMatch's score, for the order within the run. */
  score: number;
  run: () => void;
}

export interface PaletteResultSource {
  id: string;
  /** The heading its results show under. */
  section: string;
  /** Order among sources whose best matches tie: lower first. Commands come before every source. */
  rank: number;
  /** Most results one query shows from it. */
  limit: number;
  /** Results for a non-empty query, in any order. */
  search: (query: string) => PaletteResultItem[];
}

const sources = new Map<string, PaletteResultSource>();

/** Add a source, or replace the one with its id. Returns the removal. */
export function registerResultSource(source: PaletteResultSource): () => void {
  sources.set(source.id, source);
  return () => {
    if (sources.get(source.id) === source) sources.delete(source.id);
  };
}

/** The sources, by rank. */
export function getResultSources(): PaletteResultSource[] {
  return [...sources.values()].sort((a, b) => a.rank - b.rank);
}

/** How a query matches a name, or null when it doesn't. */
export function matchName(query: string, name: string): { strength: MatchStrength; score: number } | null {
  const m = fuzzyMatch(query, name);
  if (!m.match) return null;
  return { strength: name.toLowerCase().includes(query.trim().toLowerCase()) ? 2 : 1, score: m.score };
}
