/**
 * The diagrams a writing page can show (DSK-206): the groups on every canvas
 * page. One home for the right-click menu's Insert Diagram and the Diagram
 * picker ("/" and the ribbon's Insert tab), so both list, name and search them
 * alike.
 */
import { useEffect, useState } from 'react';
import type { GroupShape } from '../shapes/Shape';
import { listGroups, watchDiagrams, type GroupChoice } from '../store/diagramSources';
import { readPageLabel } from './pages/readPageLabel';

/** Every group in the document, kept current while a list of them is open. */
export function useGroupChoices(): GroupChoice[] {
  const [choices, setChoices] = useState(listGroups);
  useEffect(() => watchDiagrams(() => setChoices(listGroups())), []);
  return choices;
}

/** A group's name in a list: its name, else its label, else how many shapes it holds. */
export function groupDisplayName(group: GroupShape): string {
  if (group.name) return group.name;
  if (group.label) return group.label;
  return `Group (${group.childIds.length} items)`;
}

/** The choices whose name or canvas page contains `query`, ignoring case; all of them for an empty query. */
export function matchGroups(choices: readonly GroupChoice[], query: string): GroupChoice[] {
  const q = query.trim().toLowerCase();
  return choices.filter(({ group, pageId }) =>
    [groupDisplayName(group), readPageLabel('canvas', pageId)].some((text) => text.toLowerCase().includes(q)),
  );
}

/** What the writing keeps of a group: its id, and the name it had, for copies as text. */
export function embedAttributes(group: GroupShape): { groupId: string; groupName?: string } {
  const name = group.name || group.label;
  return { groupId: group.id, ...(name ? { groupName: name } : {}) };
}
