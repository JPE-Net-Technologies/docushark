/**
 * Prose an agent just wrote (DSK-14, prose): the relay stamps each block an MCP
 * write changes in the document's `agentProse` map, and the editor tints those
 * blocks until someone here puts the cursor in them, fading out over the same
 * ten minutes as a shape's highlight. View-only: never in the document.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor, Extension, type AnyExtension } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { ySyncPluginKey } from 'y-prosemirror';
import StarterKit from '@tiptap/starter-kit';
import * as Y from 'yjs';
import { BlockId } from './BlockIdExtension';
import { AgentProseHighlights, AGENT_PROSE_MAP, proseSeenKey } from './AgentProseHighlights';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { useSettingsStore } from '../store/settingsStore';
import { AGENT_FADE_STEP_MS, AGENT_HIGHLIGHT_MS } from '../engine/agentHighlights';

const T0 = 1_800_000_000_000;
let clock = T0;
let editor: Editor | undefined;
let ydoc: Y.Doc;
let focused = false;

const PAGE =
  '<p id="blk-a">Alpha</p><p id="blk-b">Beta</p><p id="blk-c">Gamma</p><p id="blk-d">Delta</p>';

function make(
  stamps: Record<string, number> | null,
  html = PAGE,
  pageId = 'p1',
  extra: AnyExtension[] = [],
): Editor {
  ydoc = new Y.Doc();
  if (stamps) ydoc.getMap(AGENT_PROSE_MAP).set('p1', stamps);
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, BlockId, AgentProseHighlights.configure({ ydoc, pageId, now: () => clock }), ...extra],
    content: html,
  });
  // jsdom can't focus a contenteditable; whether a person is in the text is the browser's business.
  editor.view.hasFocus = () => focused;
  return editor;
}

const tinted = () =>
  Array.from(editor!.view.dom.querySelectorAll('.agent-prose-changed')).map((el) => el.id);
const tags = () =>
  Array.from(editor!.view.dom.querySelectorAll('.agent-prose-tag')).map((el) => el.closest('[id]')?.id);
const alphaOf = (id: string) =>
  Number((editor!.view.dom.querySelector(`#${id}`) as HTMLElement).style.getPropertyValue('--agent-alpha'));

/** The position just inside block `id`, for a cursor. */
function inside(id: string): number {
  let at = -1;
  editor!.state.doc.descendants((node, pos) => {
    if (node.attrs['id'] === id) at = pos + 1;
    return at < 0;
  });
  return at;
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

beforeEach(() => {
  clock = T0;
  focused = false;
  useAgentSeenStore.setState({ seen: {} });
});

afterEach(() => {
  editor?.destroy();
  editor = undefined;
  vi.useRealTimers();
  useSettingsStore.getState().setShowAgentHighlights(true);
});

describe('blocks an agent wrote', () => {
  it('are tinted; the rest are not', () => {
    make({ 'blk-b': T0 - 1000, 'blk-d': T0 - 1000 });
    expect(tinted()).toEqual(['blk-b', 'blk-d']);
  });

  it('carry one Agent tag per run of them', () => {
    make({ 'blk-a': T0, 'blk-b': T0, 'blk-d': T0 });
    expect(tags()).toEqual(['blk-a', 'blk-d']);
    expect(editor!.view.dom.querySelector('.agent-prose-tag')?.textContent).toBe('Agent');
  });

  it("aren't tinted for another page's stamps", () => {
    make({ 'blk-b': T0 }, PAGE, 'p2');
    expect(tinted()).toEqual([]);
  });

  it('fade over ten minutes, then go', () => {
    make({ 'blk-b': T0 });
    expect(alphaOf('blk-b')).toBeCloseTo(1, 2);
    vi.useFakeTimers();
    clock = T0 + AGENT_HIGHLIGHT_MS / 2;
    editor!.view.dispatch(editor!.state.tr.setMeta('agentProseRefresh', true));
    expect(alphaOf('blk-b')).toBeCloseTo(0.5, 2);
    clock = T0 + AGENT_HIGHLIGHT_MS;
    editor!.view.dispatch(editor!.state.tr.setMeta('agentProseRefresh', true));
    expect(tinted()).toEqual([]);
  });

  it('keep fading on their own while the editor is idle', () => {
    vi.useFakeTimers();
    make({ 'blk-b': T0 });
    clock = T0 + AGENT_FADE_STEP_MS;
    vi.advanceTimersByTime(AGENT_FADE_STEP_MS);
    expect(alphaOf('blk-b')).toBeCloseTo(1 - AGENT_FADE_STEP_MS / AGENT_HIGHLIGHT_MS, 2);
  });

  it('appear when the relay stamps them, with no edit here', async () => {
    make(null);
    expect(tinted()).toEqual([]);
    ydoc.getMap(AGENT_PROSE_MAP).set('p1', { 'blk-c': T0 });
    await flush();
    expect(tinted()).toEqual(['blk-c']);
  });
});

describe('seeing them', () => {
  it('the cursor in a block marks it seen, on this device', async () => {
    make({ 'blk-b': T0, 'blk-c': T0 });
    focused = true;
    editor!.commands.setTextSelection(inside('blk-b'));
    await flush();
    expect(tinted()).toEqual(['blk-c']);
    expect(useAgentSeenStore.getState().seen[proseSeenKey('blk-b')]).toBe(T0);
  });

  it("isn't done by the cursor y-prosemirror puts back after a remote change", async () => {
    make({ 'blk-b': T0 });
    focused = true;
    // A collaborator's (or the agent's) change lands and y-prosemirror restores
    // the cursor, here inside blk-b, in its own transaction: nobody here moved it.
    const tr = editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, inside('blk-b')));
    editor!.view.dispatch(tr.setMeta(ySyncPluginKey, { isChangeOrigin: true }));
    await flush();
    expect(tinted()).toEqual(['blk-b']);
    expect(useAgentSeenStore.getState().seen[proseSeenKey('blk-b')]).toBeUndefined();
  });

  // Link's autolink and prosemirror-tables' fixTables append transactions of
  // their own; this one appends one whenever the selection is set.
  const appendsToSelections = Extension.create({
    name: 'appendsToSelections',
    addProseMirrorPlugins: () => [
      new Plugin({
        appendTransaction: (trs, _old, state) =>
          trs.some((t) => t.selectionSet) ? state.tr.setMeta('appendedByTest', true) : null,
      }),
    ],
  });

  it("isn't done when a plugin appends to y-prosemirror's change", async () => {
    make({ 'blk-b': T0 }, PAGE, 'p1', [appendsToSelections]);
    focused = true;
    const tr = editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, inside('blk-b')));
    editor!.view.dispatch(tr.setMeta(ySyncPluginKey, { isChangeOrigin: true }));
    await flush();
    expect(tinted()).toEqual(['blk-b']);
    expect(useAgentSeenStore.getState().seen[proseSeenKey('blk-b')]).toBeUndefined();
  });

  it('is still done when a plugin appends to a change made here', async () => {
    make({ 'blk-b': T0 }, PAGE, 'p1', [appendsToSelections]);
    focused = true;
    editor!.commands.setTextSelection(inside('blk-b'));
    await flush();
    expect(tinted()).toEqual([]);
    expect(useAgentSeenStore.getState().seen[proseSeenKey('blk-b')]).toBe(T0);
  });

  it("isn't done by a cursor nobody put there (the editor unfocused)", async () => {
    make({ 'blk-b': T0 });
    editor!.commands.setTextSelection(inside('blk-b'));
    await flush();
    expect(tinted()).toEqual(['blk-b']);
  });

  it('a later write by the agent tints the block again', async () => {
    make({ 'blk-b': T0 });
    focused = true;
    editor!.commands.setTextSelection(inside('blk-b'));
    await flush();
    expect(tinted()).toEqual([]);
    clock = T0 + 5_000;
    ydoc.getMap(AGENT_PROSE_MAP).set('p1', { 'blk-b': T0 + 5_000 });
    await flush();
    expect(tinted()).toEqual(['blk-b']);
  });
});

describe('the document', () => {
  it('never carries the highlight: not in its HTML, nor in its JSON', () => {
    make({ 'blk-a': T0, 'blk-b': T0 });
    expect(editor!.getHTML()).not.toMatch(/agent-prose|--agent-alpha|Agent<\//);
    expect(JSON.stringify(editor!.getJSON())).not.toMatch(/agent/);
  });

  it('a block that arrives after its stamp is tinted as it lands', () => {
    make({ 'blk-new': T0 });
    editor!.commands.insertContentAt(editor!.state.doc.content.size, '<p id="blk-new">Late</p>');
    expect(tinted()).toEqual(['blk-new']);
  });

  it('an edit elsewhere keeps the highlight on its block', () => {
    make({ 'blk-c': T0 });
    editor!.commands.insertContentAt(inside('blk-a'), 'More ');
    expect(tinted()).toEqual(['blk-c']);
  });
});

describe('the agent-changes setting', () => {
  it('off, nothing is tinted', () => {
    useSettingsStore.getState().setShowAgentHighlights(false);
    make({ 'blk-b': T0 });
    expect(tinted()).toEqual([]);
    expect(tags()).toEqual([]);
  });

  it('turned off and on, clears and shows them at once, with no edit here', async () => {
    make({ 'blk-b': T0 });
    expect(tinted()).toEqual(['blk-b']);

    useSettingsStore.getState().setShowAgentHighlights(false);
    await flush();
    expect(tinted()).toEqual([]);

    useSettingsStore.getState().setShowAgentHighlights(true);
    await flush();
    expect(tinted()).toEqual(['blk-b']);
  });

  it('off, a cursor in the block still marks it seen, as selecting a shape does', async () => {
    useSettingsStore.getState().setShowAgentHighlights(false);
    make({ 'blk-b': T0 });
    focused = true;
    editor!.commands.setTextSelection(inside('blk-b'));
    await flush();
    expect(useAgentSeenStore.getState().seen[proseSeenKey('blk-b')]).toBe(T0);
  });

  it("off, a block the person rewrites isn't tagged Agent once the marks are back on", async () => {
    useSettingsStore.getState().setShowAgentHighlights(false);
    make({ 'blk-b': T0 });
    focused = true;
    editor!.commands.setTextSelection(inside('blk-b'));
    editor!.commands.insertContent('My own words ');
    await flush();

    useSettingsStore.getState().setShowAgentHighlights(true);
    await flush();
    expect(tinted()).toEqual([]);
    expect(tags()).toEqual([]);
  });

  it('stops listening to the setting when the editor goes', () => {
    const unsubscribed = vi.fn();
    const subscribe = useSettingsStore.subscribe;
    const spy = vi.spyOn(useSettingsStore, 'subscribe').mockImplementation((listener) => {
      const unsubscribe = subscribe(listener);
      return () => {
        unsubscribed();
        unsubscribe();
      };
    });
    make({ 'blk-b': T0 });
    expect(spy).toHaveBeenCalledTimes(1);

    editor!.destroy();
    editor = undefined;
    expect(unsubscribed).toHaveBeenCalledTimes(1);
  });
});
