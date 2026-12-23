import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { Awareness } from 'y-protocols/awareness';
import { Doc } from 'yjs';
import { ProseCarets } from './ProseCarets';

let editor: Editor | null = null;
afterEach(() => editor?.destroy());

describe('ProseCarets', () => {
  it('leaves who the local user is alone when an editor opens', () => {
    const ydoc = new Doc();
    const awareness = new Awareness(ydoc);
    const user = { id: 'u-ana', name: 'Ana Duarte', color: '#1d5fd1', cursor: { x: 4, y: 9 }, selection: ['s-1'] };
    awareness.setLocalStateField('user', user);
    editor = new Editor({
      extensions: [
        StarterKit.configure({ history: false }),
        Collaboration.configure({ document: ydoc, field: 'prose:p-1' }),
        ProseCarets.configure({ provider: { awareness } }),
      ],
    });
    expect(awareness.getLocalState()?.['user']).toEqual(user);
  });
});
