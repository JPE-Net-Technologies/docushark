/**
 * Every page on show, in one sequence (DSK-261): the writing pages in order,
 * then the diagrams. The phone's page bar steps through it and the Pages sheet
 * lists it, so the two agree. A page waiting out its delete's Undo isn't in it.
 */

import { useMemo } from 'react';
import { usePageStore } from '../../store/pageStore';
import { usePendingDeleteIds } from '../../store/pendingPageDeleteStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import type { PageKind } from './pageLabel';

export interface PageRef {
  kind: PageKind;
  id: string;
}

/** The sequence from the two orders and the pages waiting to be deleted. Pure. */
export function buildPageSequence(
  writing: readonly string[],
  diagrams: readonly string[],
  pending: ReadonlySet<string>,
): PageRef[] {
  return [
    ...writing.filter((id) => !pending.has(id)).map((id) => ({ kind: 'prose' as const, id })),
    ...diagrams.filter((id) => !pending.has(id)).map((id) => ({ kind: 'canvas' as const, id })),
  ];
}

/** The sequence, kept current. */
export function usePageSequence(): PageRef[] {
  const writing = useRichTextPagesStore((s) => s.pageOrder);
  const diagrams = usePageStore((s) => s.pageOrder);
  const pending = usePendingDeleteIds();
  return useMemo(() => buildPageSequence(writing, diagrams, pending), [writing, diagrams, pending]);
}

/** Where a page sits in the sequence, or -1. */
export function indexInSequence(sequence: readonly PageRef[], page: PageRef | null): number {
  if (!page) return -1;
  return sequence.findIndex((p) => p.kind === page.kind && p.id === page.id);
}
