/**
 * The shared prose editor shows what an agent wrote (DSK-14, prose): blocks the
 * relay stamped in the document's `agentProse` map are tinted. A real editor
 * bound to a real Y.Doc.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { CollaborativeProseEditor } from './CollaborativeProseEditor';
import { AGENT_PROSE_MAP } from '../tiptap/AgentProseHighlights';
import { useAgentSeenStore } from '../store/agentSeenStore';

afterEach(cleanup);

describe('the shared prose editor', () => {
  it('tints the blocks an agent wrote, on its own page only', async () => {
    useAgentSeenStore.setState({ seen: {} });
    const ydoc = new Y.Doc();
    ydoc.getMap(AGENT_PROSE_MAP).set('p1', { 'blk-agent': Date.now() });
    ydoc.getMap(AGENT_PROSE_MAP).set('p2', { 'blk-mine': Date.now() });
    let editor: Editor | null = null;
    const view = render(
      <CollaborativeProseEditor ydoc={ydoc} field="prose:p1" pageId="p1" onEditorReady={(e) => (editor = e)} />,
    );
    await waitFor(() => expect(editor).not.toBeNull());
    act(() => {
      editor!.commands.setContent('<p id="blk-agent">From the agent</p><p id="blk-mine">Mine</p>');
    });
    const tinted = Array.from(view.container.querySelectorAll('.agent-prose-changed')).map((el) => el.id);
    expect(tinted).toEqual(['blk-agent']);
  });
});
