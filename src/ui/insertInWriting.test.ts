/**
 * Insert in writing: from a selection on the canvas to a picture in the text,
 * with real stores and a real editor. The panel that hosts the editor is
 * played by `setActiveProseEditor`; that it calls it in time is tested with it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

import '../shapes/Rectangle';
import '../shapes/Group';
import { EmbeddedGroup } from '../tiptap/EmbeddedGroupExtension';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePageStore } from '../store/pageStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { Shape } from '../shapes/Shape';
import { setActiveProseEditor } from './activeProseEditor';
import { canInsertInWriting, insertInWriting } from './insertInWriting';

const rect = (id: string, x = 0) =>
  ({ id, type: 'rectangle', x, y: 0, width: 10, height: 10, rotation: 0, opacity: 1, locked: false, visible: true }) as unknown as Shape;

let editor: Editor;
function openWriting(html: string) {
  editor = new Editor({ extensions: [StarterKit, EmbeddedGroup], content: html });
  setActiveProseEditor(editor);
}
/** The page as its blocks: `[g]` for a diagram, a paragraph by its text. */
const page = () =>
  editor.getJSON().content!.map((block) =>
    block.type === 'embeddedGroup' ? `[${block.attrs!['groupId']}]` : (block.content ?? []).map((node) => node.text ?? node.type).join(''),
  );
const placeCaret = (at: number) => {
  editor.commands.setTextSelection(at);
  editor.emit('focus', { editor, event: new FocusEvent('focus'), transaction: editor.state.tr });
};
const select = (...ids: string[]) => useSessionStore.getState().select(ids);
const shapes = () => useDocumentStore.getState().shapes;
const toast = () => [...useNotificationStore.getState().notifications].pop();
const mode = (value: 'relaxed' | 'designer') =>
  useUIPreferencesStore.setState((state) => ({ layout: { ...state.layout, defaultMode: value } }));

beforeEach(() => {
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  const canvas = usePageStore.getState().createPage('Canvas');
  usePageStore.getState().setActivePage(canvas);
  useHistoryStore.getState().setActivePage(canvas);
  for (const [i, id] of ['a', 'b', 'c'].entries()) useDocumentStore.getState().addShape(rect(id, i * 20));
  useDocumentStore.getState().groupShapes(['a', 'b'], 'g');
  useRichTextPagesStore.setState({
    pages: { p: { id: 'p', name: 'Prose', content: '<h1>Orders</h1>', createdAt: 0, modifiedAt: 0 } },
    pageOrder: ['p'],
    activePageId: 'p',
  } as never);
  useNotificationStore.setState({ notifications: [] });
  mode('relaxed');
  useSessionStore.setState({ relaxedFocus: 'split', editorFullscreen: false });
  useSessionStore.getState().clearSelection();
});

afterEach(() => {
  vi.useRealTimers();
  setActiveProseEditor(null);
  editor?.destroy();
});

describe('where the diagram goes', () => {
  const one = '<p>One</p>', two = '<p>Two</p>', empty = '<p></p>';
  const older = '<div data-type="embedded-group" data-group-id="h"></div>';

  it.each([
    ['after the paragraph the caret was left in, never inside it', one + two, 2, ['One', '[g]', 'Two']],
    ['with a line after it, at the end of the page', one + two, 7, ['One', 'Two', '[g]', '']],
    ['in place of an empty line', one + empty + two, 6, ['One', '[g]', 'Two']],
    ['after the whole list the caret is in', '<ul><li><p>x</p></li><li><p>y</p></li></ul>' + two, 4, ['listItemlistItem', '[g]', 'Two']],
  ])('is %s', async (_where, html, caret, expected) => {
    openWriting(html);
    placeCaret(caret);
    select('g');
    await insertInWriting();
    expect(page()).toEqual(expected);
  });

  it.each([
    ['the end of the page', one + two, ['One', 'Two', '[g]', '']],
    ['its empty last line', one + empty, ['One', '[g]', '']],
    ['an empty page', empty, ['[g]', '']],
  ])('is %s when nobody has put the caret anywhere', async (_where, html, expected) => {
    openWriting(html);
    // Where an editor opens it, unseen.
    editor.commands.setTextSelection(1);
    select('g');
    await insertInWriting();
    expect(page()).toEqual(expected);
  });

  it.each([
    ['from a paragraph', one + two, 2, ['One', '[g]', '[outer]', 'Two']],
    ['from an empty line', one + empty + two, 6, ['One', '[g]', '[outer]', 'Two']],
    ['from an empty last line', one + empty, 6, ['One', '[g]', '[outer]', '']],
    ['from the last paragraph', one, 2, ['One', '[g]', '[outer]', '']],
  ])('is after the last one, when several go in a row %s', async (_where, html, caret, expected) => {
    openWriting(html);
    placeCaret(caret);
    select('g');
    await insertInWriting();
    select('c', 'g');
    await insertInWriting();
    const [outer] = useSessionStore.getState().getSelectedIds();
    expect(page()).toEqual(expected.map((block) => (block === '[outer]' ? `[${outer}]` : block)));
  });

  // The diagram itself is never left selected: the next letter typed would replace it.
  it.each([
    ['stays where it was', one + two, 2, ['O|ne', '[g]', 'Two']],
    ['goes on after the diagram, from an empty last line', one + empty, 6, ['One', '[g]', '|']],
    ['goes to the text before, from an empty line between', one + empty + two, 6, ['One|', '[g]', 'Two']],
    ['goes to the text after, with none before', empty + two, 1, ['[g]', '|Two']],
    ['passes an older diagram for the text after it', empty + older + two, 1, ['[g]', '[h]', '|Two']],
    ['gets a line of its own, with no text before or after', empty + older, 1, ['[g]', '|', '[h]']],
  ])('leaves a caret that %s', async (_where, html, caret, expected) => {
    openWriting(html);
    placeCaret(caret);
    select('g');
    await insertInWriting();
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText('|'));
    expect(page()).toEqual(expected);
  });

  it('is one step to undo', async () => {
    openWriting(one + two);
    placeCaret(2);
    select('g');
    await insertInWriting();
    editor.commands.undo();
    expect(page()).toEqual(['One', 'Two']);
  });
});

describe('what goes in', () => {
  beforeEach(() => openWriting('<p>One</p>'));

  it('is the selected group, by its name, which the canvas keeps as it was', async () => {
    useDocumentStore.getState().updateShape('g', { name: 'Order steps' } as Partial<Shape>);
    select('g');
    const before = shapes();
    await insertInWriting();
    expect(editor.getHTML()).toContain('data-group-id="g" data-group-name="Order steps"');
    expect(shapes()).toBe(before);
    expect(toast()).toMatchObject({ severity: 'success', message: 'Added to “Orders”.' });
  });

  it('is several shapes grouped first, in a step of its own on the canvas', async () => {
    select('g', 'c');
    await insertInWriting();
    const [made] = useSessionStore.getState().getSelectedIds();
    expect(shapes()[made!]).toMatchObject({ type: 'group', childIds: expect.arrayContaining(['g', 'c']) });
    expect(page()).toEqual(['One', `[${made}]`, '']);
    expect(toast()!.message).toBe('Grouped, and added to “Orders”.');

    useHistoryStore.getState().undo();
    expect(shapes()[made!]).toBeUndefined();
    expect(page()).toEqual(['One', `[${made}]`, '']);
  });

  it.each([
    ['nothing', []],
    ['one plain shape', ['c']],
    ['shapes that are inside a group already', ['a', 'b']],
  ])('is not offered for %s', async (_what, ids) => {
    select(...ids);
    expect(canInsertInWriting()).toBe(false);
    await insertInWriting();
    expect(page()).toEqual(['One']);
    expect(Object.keys(shapes())).toHaveLength(4);
  });
});

describe('getting the writing on screen', () => {
  it('shows it beside the canvas when the canvas has the screen', async () => {
    openWriting('<p>One</p>');
    useSessionStore.setState({ relaxedFocus: 'diagram' });
    select('g');
    await insertInWriting();
    expect(useSessionStore.getState().relaxedFocus).toBe('split');
  });

  it('opens the document panel in the other layouts when it’s hidden', async () => {
    openWriting('<p>One</p>');
    mode('designer');
    useUIPreferencesStore.getState().setPanelVisibleFor('designer', 'document', false);
    select('g');
    await insertInWriting();
    expect(useUIPreferencesStore.getState().layout.modeOverrides.designer.document?.visible).toBe(true);
  });

  it('waits for the editor to open', async () => {
    select('g');
    const done = insertInWriting();
    openWriting('<p>One</p>');
    await done;
    expect(page()).toEqual(['One', '[g]', '']);
  });

  it('says so when it can’t be edited, and adds nothing', async () => {
    openWriting('<p>One</p>');
    editor.setEditable(false);
    select('g');
    await insertInWriting();
    expect(page()).toEqual(['One']);
    expect(toast()).toMatchObject({ severity: 'warning', message: 'The diagram wasn’t added: “Orders” can’t be edited here.' });
  });

  it('adds nothing to another document opened meanwhile', async () => {
    select('g');
    const done = insertInWriting();
    useDocumentStore.getState().clear();
    usePageStore.getState().reset();
    openWriting('<p>Another document</p>');
    await done;
    expect(page()).toEqual(['Another document']);
    expect(toast()).toBeUndefined();
  });

  it('says so when no editor opens, and never adds it later', async () => {
    vi.useFakeTimers();
    select('g');
    const done = insertInWriting();
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(toast()!.severity).toBe('warning');
    openWriting('<p>One</p>');
    await vi.runAllTimersAsync();
    expect(page()).toEqual(['One']);
  });
});
