/**
 * Insert in writing: the selected diagram, shown where it's explained. A group
 * goes in as it is; several shapes are grouped first, so the writing has one
 * thing to show and to follow. It lands after the paragraph the caret was left
 * in, or at the end of the page when nobody has placed one, and never inside a
 * sentence.
 */
import type { Editor } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';
import { groupableSelection, groupSelection, selectedGroup } from '../engine/groupCommands';
import type { GroupShape } from '../shapes/Shape';
import { useNotificationStore } from '../store/notificationStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { findGroup } from '../store/diagramSources';
import { isEmptyLine, leaveCaret, placeDiagram } from '../tiptap/EmbeddedGroupExtension';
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
  // Another document opened meanwhile, or the diagram was deleted.
  if (!findGroup(group.id)) return;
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

/**
 * Put a picture of `group` into the writing and bring it into view. The caret
 * stays where it was left. Moved while the text hasn't got focus, it can't be
 * put back by clicking the same place, which ProseMirror takes as no change,
 * and what's typed next would go wherever the caret really is.
 */
export function insertDiagram(editor: Editor, group: GroupShape): void {
  const { tr } = editor.state;
  const { from, to } = insertionPoint(editor);
  const last = to === tr.doc.content.size;
  const after = placeDiagram(tr, { from, to }, embedAttributes(group));
  // In place of the empty line it was on, the caret goes to the text before, so the next diagram lands after this one.
  if (from < to && !last) {
    leaveCaret(tr, after, Selection.findFrom(tr.doc.resolve(from), -1, true) ?? Selection.findFrom(tr.doc.resolve(after), 1, true));
  }
  editor.view.dispatch(tr);
  // Once it has its height, and a panel that was hidden has laid out.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (editor.isDestroyed) return;
      const dom = editor.view.nodeDOM(from);
      if (dom instanceof HTMLElement) dom.scrollIntoView?.({ block: 'center' });
    }),
  );
}

/** Where a diagram goes: after a block, or in place of an empty line. */
function insertionPoint(editor: Editor): { from: number; to: number } {
  const { doc, selection } = editor.state;
  let after = doc.content.size;
  if (isCaretPlaced()) after = selection.$to.depth > 0 ? selection.$to.after(1) : selection.to;
  const block = doc.resolve(after).nodeBefore;
  if (block && isEmptyLine(block)) return { from: after - block.nodeSize, to: after };
  // After the diagrams there already, so several go in the order they're added.
  for (let next = doc.resolve(after).nodeAfter; next?.type.name === 'embeddedGroup'; next = doc.resolve(after).nodeAfter) {
    after += next.nodeSize;
  }
  return { from: after, to: after };
}
