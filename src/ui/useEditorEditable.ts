import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';

/**
 * Whether an editor can be edited now. A permission flip in mid-session
 * (JP-370) is `setEditable`, which emits `update` and never remounts the
 * editor, so reading `editor.isEditable` in a render stays one flip behind.
 */
export function useEditorEditable(editor: Editor | null): boolean {
  const [editable, setEditable] = useState(() => editor?.isEditable ?? false);
  useEffect(() => {
    if (!editor) return;
    const sync = () => setEditable(editor.isEditable);
    sync();
    editor.on('update', sync);
    editor.on('create', sync);
    return () => {
      editor.off('update', sync);
      editor.off('create', sync);
    };
  }, [editor]);
  return editable;
}
