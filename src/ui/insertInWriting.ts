/**
 * Insert in writing: the selected diagram, shown where it's explained. A group
 * goes in as it is; several shapes are grouped first, so the writing has one
 * thing to show and to follow. It lands after the paragraph the caret was left
 * in, or at the end of the page when nobody has placed one, and never inside a
 * sentence.
 */
import type { Editor } from '@tiptap/core';
import { groupableSelection, groupSelection, selectedGroup } from '../engine/groupCommands';
import type { GroupShape } from '../shapes/Shape';
import { useNotificationStore } from '../store/notificationStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { isCaretPlaced, whenProseEditorActive } from './activeProseEditor';
import { embedAttributes } from './embeddedGroups';
import { showWriting } from './pages/openPage';
import { readPageLabel } from './pages/readPageLabel';

/** How long the writing may take to come on screen. */
const WRITING_OPENS_MS = 3000;

export function canInsertInWriting(): boolean {
  return selectedGroup() !== null || groupableSelection().length >= 2;
}

export async function insertInWriting(): Promise<void> {
  const already = selectedGroup();
  const group = already ?? groupSelection();
  if (!group) return;

  showWriting();
  const editor = await whenProseEditorActive(WRITING_OPENS_MS);
  const pageId = useRichTextPagesStore.getState().activePageId;
  const page = pageId ? `“${readPageLabel('prose', pageId)}”` : 'the writing';
  const notify = useNotificationStore.getState();
  if (!editor?.isEditable) {
    notify.warning(`The diagram wasn’t added: ${page} can’t be edited here.`);
    return;
  }
  insertDiagram(editor, group);
  notify.success(already ? `Added to ${page}.` : `Grouped, and added to ${page}.`);
}

/** Put a picture of `group` into the writing, select it and bring it into view. */
export function insertDiagram(editor: Editor, group: GroupShape): void {
  const diagram = { type: 'embeddedGroup', attrs: embedAttributes(group) };
  const { from, to } = insertionPoint(editor);
  const last = to === editor.state.doc.content.size;
  editor
    .chain()
    // At the end of the page, with a line after it to go on writing on.
    .insertContentAt({ from, to }, last ? [diagram, { type: 'paragraph' }] : diagram)
    .setNodeSelection(from)
    .run();
  // Once it has its height, and a panel that was hidden has laid out.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (editor.isDestroyed) return;
      const dom = editor.view.nodeDOM(from);
      if (dom instanceof HTMLElement) dom.scrollIntoView?.({ block: 'center' });
    }),
  );
}

/** Where a diagram goes: after a block, or in place of an empty paragraph. */
function insertionPoint(editor: Editor): { from: number; to: number } {
  const { doc, selection } = editor.state;
  const end = doc.content.size;
  let after = end;
  if (isCaretPlaced()) after = selection.$to.depth > 0 ? selection.$to.after(1) : selection.to;
  const block = doc.resolve(after).nodeBefore;
  const empty = block?.type.name === 'paragraph' && block.content.size === 0;
  return { from: empty ? after - block.nodeSize : after, to: after };
}
