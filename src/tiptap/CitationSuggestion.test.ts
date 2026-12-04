/**
 * Tests for the `@`-trigger citation autocomplete (JP-89 delight slice).
 *
 * The pure trigger/filter helpers are unit-tested directly; activation +
 * commit are exercised through a headless `Editor` (jsdom), reading the plugin
 * state via `citationSuggestionKey` and inserting via `commitActiveSuggestion`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TextSelection } from '@tiptap/pm/state';
import { DOMParser, Slice } from '@tiptap/pm/model';
import { CitationInline, Bibliography } from './CitationExtension';
import {
  CitationSuggestion,
  citationSuggestionKey,
  commitActiveSuggestion,
  matchCitationTrigger,
  filterReferences,
  pickSuggestion,
} from './CitationSuggestion';
import { referenceShortLabel } from '../services/citations/preview';
import { useReferenceStore } from '../store/referenceStore';
import { extensions as appExtensions } from '../ui/TiptapEditor';
import type { CSLItem } from '../types/Citation';

const extensions = [
  StarterKit.configure({ history: false }),
  CitationInline,
  Bibliography,
  CitationSuggestion,
];

const smith: CSLItem = {
  id: 'smith2020',
  type: 'article-journal',
  title: 'On the Behaviour of Things',
  author: [{ family: 'Smith', given: 'Jane' }],
  issued: { 'date-parts': [[2020]] },
};
const doe: CSLItem = {
  id: 'doe2019',
  type: 'book',
  title: 'A Treatise',
  author: [{ family: 'Doe', given: 'John' }],
  issued: { 'date-parts': [[2019]] },
};

function makeEditor() {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, extensions, content: '<p></p>' });
  return { editor, element };
}

beforeEach(() => useReferenceStore.getState().clear());

describe('matchCitationTrigger', () => {
  it('matches `@` at the start of a block', () => {
    expect(matchCitationTrigger('@smi')).toEqual({ query: 'smi', from: 0 });
  });
  it('matches `@` after whitespace and reports the @ offset', () => {
    expect(matchCitationTrigger('see @smith')).toEqual({ query: 'smith', from: 4 });
  });
  it('matches a bare `@` with an empty query', () => {
    expect(matchCitationTrigger('hello @')).toEqual({ query: '', from: 6 });
  });
  it('matches after an opening bracket', () => {
    expect(matchCitationTrigger('(@doe')).toEqual({ query: 'doe', from: 1 });
  });
  it('does NOT match `@` glued to a preceding word (emails)', () => {
    expect(matchCitationTrigger('user@host')).toBeNull();
  });
  it('does NOT match once whitespace breaks the token', () => {
    expect(matchCitationTrigger('@smith now')).toBeNull();
  });
});

describe('filterReferences', () => {
  it('returns all (capped) for an empty query', () => {
    expect(filterReferences([smith, doe], '')).toHaveLength(2);
    expect(filterReferences([smith, doe], '', 1)).toHaveLength(1);
  });
  it('filters by author/title preview and by id', () => {
    expect(filterReferences([smith, doe], 'smith').map((r) => r.id)).toEqual(['smith2020']);
    expect(filterReferences([smith, doe], 'treatise').map((r) => r.id)).toEqual(['doe2019']);
    expect(filterReferences([smith, doe], 'doe2019').map((r) => r.id)).toEqual(['doe2019']);
  });
});

describe('suggestion activation + commit (headless editor)', () => {
  it('activates on a `@` token and tracks the query', () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('@smi');

    const state = citationSuggestionKey.getState(editor.state)!;
    expect(state.from).not.toBeNull();
    expect(state.query).toBe('smi');

    editor.destroy();
    element.remove();
  });

  it('inserts a citationInline for the highlighted ref and removes the @token', () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('see @smi');

    expect(commitActiveSuggestion(editor.view)).toBe(true);

    const html = editor.getHTML();
    expect(html).toContain('data-ref-id="smith2020"');
    expect(html).not.toContain('@smi'); // the trigger token was consumed
    // suggestion is closed after commit
    expect(citationSuggestionKey.getState(editor.state)!.from).toBeNull();

    editor.destroy();
    element.remove();
  });

  it('commits an explicitly-named ref (the popup click path)', () => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(doe);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('@');

    expect(commitActiveSuggestion(editor.view, 'doe2019')).toBe(true);
    expect(editor.getHTML()).toContain('data-ref-id="doe2019"');

    editor.destroy();
    element.remove();
  });

  it('does not activate inside an email-like token', () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('mail user@host');

    expect(citationSuggestionKey.getState(editor.state)!.from).toBeNull();
    expect(commitActiveSuggestion(editor.view)).toBe(false);

    editor.destroy();
    element.remove();
  });

  it('deactivates when the caret leaves the token', () => {
    useReferenceStore.getState().addReference(smith);
    const { editor, element } = makeEditor();
    editor.commands.insertContent('@smi');
    expect(citationSuggestionKey.getState(editor.state)!.from).not.toBeNull();

    // Move the caret to the very start of the doc, away from the token.
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.atStart(editor.state.doc)),
    );
    expect(citationSuggestionKey.getState(editor.state)!.from).toBeNull();

    editor.destroy();
    element.remove();
  });
});

describe('citing several references at once', () => {
  // The app's own extension list, so the keys meet the editor's own shortcuts
  // (Shift+Enter is a line break everywhere else).
  let open: Array<{ editor: Editor; element: HTMLElement }> = [];
  async function appEditor(content = '<p></p>') {
    const element = document.createElement('div');
    document.body.appendChild(element);
    const editor = new Editor({ element, extensions: appExtensions, content });
    editor.commands.focus('end');
    open.push({ editor, element });
    return editor;
  }
  afterEach(() => {
    for (const { editor, element } of open) {
      editor.destroy();
      element.remove();
    }
    open = [];
  });

  function press(editor: Editor, key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    editor.view.dom.dispatchEvent(event);
    return event;
  }
  const picker = (editor: Editor) => citationSuggestionKey.getState(editor.state)!;
  function citations(editor: Editor) {
    const found: Array<Record<string, unknown>> = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'citationInline') found.push(node.attrs);
    });
    return found;
  }
  const popup = () => document.querySelector<HTMLElement>('.citation-suggest')!;
  const rows = () => Array.from(popup().querySelectorAll<HTMLElement>('.citation-suggest-row'));

  beforeEach(() => {
    useReferenceStore.getState().addReference(smith);
    useReferenceStore.getState().addReference(doe);
  });

  it('Shift+Enter adds the highlighted reference and keeps the picker open for the next', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @smi');
    press(editor, 'Enter', { shiftKey: true });

    expect(picker(editor).picked).toEqual(['smith2020']);
    expect(picker(editor).from).not.toBeNull();
    // The typed query goes, so the whole library shows for the next pick; no
    // line break, no citation yet.
    expect(editor.getText()).toBe('see @');
    expect(editor.getHTML()).not.toContain('<br');
    expect(citations(editor)).toHaveLength(0);
  });

  it('Enter then inserts one citation of every picked reference, in the order picked', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('doe');
    press(editor, 'Enter');

    const [cite, ...rest] = citations(editor);
    expect(rest).toHaveLength(0);
    expect(cite!['refId']).toBe('smith2020');
    expect(JSON.parse(cite!['items'] as string)).toEqual([{ refId: 'smith2020' }, { refId: 'doe2019' }]);
    expect(editor.getText()).not.toContain('@');
    expect(picker(editor).picked).toEqual([]);
  });

  it('a citation of one reference stays a plain citation', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter');

    expect(citations(editor)).toEqual([expect.objectContaining({ refId: 'smith2020', items: null })]);
  });

  it('Shift+Enter on a picked reference takes it out again', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    // The query is gone and nothing is highlighted, so Shift+Enter changes nothing.
    press(editor, 'Enter', { shiftKey: true });
    expect(picker(editor).picked).toEqual(['smith2020']);

    // Smith heads the list: the arrow highlights it, and Shift+Enter takes it out.
    press(editor, 'ArrowDown');
    press(editor, 'Enter', { shiftKey: true });
    expect(picker(editor).picked).toEqual([]);
    expect(editor.getText()).toBe('@');
  });

  it('Enter with no match still inserts the references already picked', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('doe');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('zzz');
    press(editor, 'Enter');

    const [cite] = citations(editor);
    expect(JSON.parse(cite!['items'] as string)).toEqual([{ refId: 'smith2020' }, { refId: 'doe2019' }]);
    expect(editor.getText()).not.toContain('zzz');
  });

  it('Enter on a reference already picked cites it once', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    // Smith heads the cleared list, highlighted, and is already picked.
    press(editor, 'Enter');

    expect(citations(editor)).toEqual([expect.objectContaining({ refId: 'smith2020', items: null })]);
  });

  it('keeps the keys while nothing matches, so the picked references stay', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('zzz');

    // Arrows would take the caret out of the token; a line break would end it.
    expect(press(editor, 'ArrowDown').defaultPrevented).toBe(true);
    expect(press(editor, 'ArrowUp').defaultPrevented).toBe(true);
    press(editor, 'Enter', { shiftKey: true });
    expect(editor.getHTML()).not.toContain('<br');
    expect(picker(editor).picked).toEqual(['smith2020']);
  });

  it('gives the arrows back when nothing is picked or matching', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@zzz');

    expect(press(editor, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('Escape drops the picked references', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    press(editor, 'Escape');
    expect(picker(editor).picked).toEqual([]);

    // Typing on opens the picker afresh.
    editor.commands.insertContent('d');
    expect(picker(editor).closed).toBe(false);
    expect(picker(editor).picked).toEqual([]);
  });

  it('keeps the picked references while someone else edits earlier in the document', async () => {
    const editor = await appEditor('<p>First</p><p></p>');
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });

    // A collaborator's edit: text lands before the token; the caret moves with it.
    editor.view.dispatch(editor.state.tr.insertText('More ', 1));

    expect(picker(editor).from).not.toBeNull();
    expect(picker(editor).picked).toEqual(['smith2020']);
  });

  /**
   * A collaborator's change as y-prosemirror applies it: the whole document
   * replaced, and the caret put back where it was in the text.
   */
  function remoteChange(editor: Editor, html: string, caretShift: number) {
    const { state } = editor;
    const parsed = DOMParser.fromSchema(state.schema).parse(Object.assign(document.createElement('div'), { innerHTML: html }));
    const tr = state.tr.replace(0, state.doc.content.size, new Slice(parsed.content, 0, 0));
    tr.setSelection(TextSelection.create(tr.doc, state.selection.from + caretShift));
    editor.view.dispatch(tr);
  }

  it("keeps the picked references through a collaborator's change after the token", async () => {
    const editor = await appEditor('<p></p><p>Other</p>');
    editor.commands.setTextSelection(1);
    editor.commands.insertContent('See @smi');
    press(editor, 'Enter', { shiftKey: true });

    remoteChange(editor, '<p>See @</p><p>Other words</p>', 0);

    expect(picker(editor).from).not.toBeNull();
    expect(picker(editor).picked).toEqual(['smith2020']);
  });

  it("keeps the picked references and a dismissal through a collaborator's change before the token", async () => {
    const editor = await appEditor('<p>First</p><p></p>');
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('do');

    remoteChange(editor, '<p>More First</p><p>@do</p>', 5);
    expect(picker(editor).from).not.toBeNull();
    expect(picker(editor).picked).toEqual(['smith2020']);

    press(editor, 'Escape');
    remoteChange(editor, '<p>Much More First</p><p>@do</p>', 5);
    expect(picker(editor).closed).toBe(true);
  });

  it('starts afresh when a whole-document replace changes the token, as loading another document can', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });

    remoteChange(editor, '<p>@x</p>', 1);

    expect(picker(editor).query).toBe('x');
    expect(picker(editor).picked).toEqual([]);
  });

  it('opens afresh on another @ with the same query', async () => {
    const editor = await appEditor('<p>One @</p><p>Two @</p>');
    editor.commands.setTextSelection(6);
    press(editor, 'Enter', { shiftKey: true });
    expect(picker(editor).picked).toEqual(['smith2020']);

    // The caret jumps straight to the other token, its query empty too.
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(picker(editor).from).toBe(editor.state.doc.content.size - 2);
    expect(picker(editor).picked).toEqual([]);

    press(editor, 'Escape');
    editor.commands.setTextSelection(6);
    expect(picker(editor).closed).toBe(false);
  });

  it('stays dismissed while someone else edits earlier in the document', async () => {
    const editor = await appEditor('<p>First</p><p></p>');
    editor.commands.insertContent('@smi');
    press(editor, 'Escape');

    editor.view.dispatch(editor.state.tr.insertText('More ', 1));

    expect(picker(editor).closed).toBe(true);
    expect(popup().style.display).toBe('none');
  });

  it('leaves Shift+Enter a line break when no picker is open', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('plain text');
    press(editor, 'Enter', { shiftKey: true });

    expect(editor.getHTML()).toContain('<br');
  });

  it('shows the picked references above the list and marks their rows', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });

    const chips = Array.from(popup().querySelectorAll('.citation-suggest-chip'));
    expect(chips.map((chip) => chip.textContent)).toEqual([expect.stringContaining('Smith (2020)')]);
    const [smithRow, doeRow] = rows();
    expect(smithRow!.classList.contains('is-picked')).toBe(true);
    expect(smithRow!.querySelector('.citation-suggest-add')!.getAttribute('aria-pressed')).toBe('true');
    expect(doeRow!.classList.contains('is-picked')).toBe(false);
    expect(doeRow!.querySelector('.citation-suggest-add')!.getAttribute('aria-pressed')).toBe('false');
  });

  it("a row's add button picks it, and a click on another row inserts them all", async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@');
    const row = (name: string) => rows().find((el) => el.textContent?.includes(name))!;
    row('Smith').querySelector<HTMLButtonElement>('.citation-suggest-add')!.click();
    expect(picker(editor).picked).toEqual(['smith2020']);
    expect(citations(editor)).toHaveLength(0);

    // Doe's row isn't the highlighted one: the click names its own reference.
    expect(row('Doe').querySelector('.citation-suggest-item')!.classList.contains('is-active')).toBe(false);
    row('Doe').querySelector<HTMLButtonElement>('.citation-suggest-item')!.click();
    const [cite] = citations(editor);
    expect(JSON.parse(cite!['items'] as string)).toEqual([{ refId: 'smith2020' }, { refId: 'doe2019' }]);
  });

  it("a chip's button takes its reference out and keeps what was typed", async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('do');
    popup().querySelector<HTMLButtonElement>('.citation-suggest-chip')!.click();

    expect(picker(editor).picked).toEqual([]);
    expect(editor.getText()).toBe('@do');
    expect(popup().querySelectorAll('.citation-suggest-chip')).toHaveLength(0);
  });

  // Smith is the library's first entry: after a pick, the empty query lists it
  // first, and highlighting it would cite a reference nobody chose.
  it('after a pick nothing is highlighted, so Enter inserts exactly what was picked', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @doe');
    press(editor, 'Enter', { shiftKey: true });

    expect(picker(editor).index).toBe(-1);
    expect(popup().querySelector('.citation-suggest-item.is-active')).toBeNull();
    press(editor, 'Enter');
    expect(citations(editor)).toEqual([expect.objectContaining({ refId: 'doe2019', items: null })]);
  });

  it('typing after a pick highlights a match, and erasing it leaves nothing highlighted again', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @doe');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('sm');
    expect(picker(editor).index).toBe(0);

    const caret = editor.state.selection.from;
    editor.commands.deleteRange({ from: caret - 2, to: caret });
    expect(picker(editor).index).toBe(-1);
    press(editor, 'Enter');
    expect(citations(editor)).toEqual([expect.objectContaining({ refId: 'doe2019', items: null })]);
  });

  it('the arrows step in from no highlight: down to the first row, up to the last', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @doe');
    press(editor, 'Enter', { shiftKey: true });
    press(editor, 'ArrowUp');
    expect(picker(editor).index).toBe(1);

    const other = await appEditor();
    other.commands.insertContent('see @doe');
    press(other, 'Enter', { shiftKey: true });
    press(other, 'ArrowDown');
    expect(picker(other).index).toBe(0);
    // Now Enter adds the highlighted row to the picked one.
    press(other, 'Enter');
    const [cite] = citations(other);
    expect(JSON.parse(cite!['items'] as string)).toEqual([{ refId: 'doe2019' }, { refId: 'smith2020' }]);
  });

  it('a fresh @ still highlights the first row, so Enter cites one reference at once', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @');
    expect(picker(editor).index).toBe(0);
    press(editor, 'Enter');
    expect(citations(editor)).toEqual([expect.objectContaining({ refId: 'smith2020', items: null })]);
  });

  it('taking the last pick out of an empty query highlights the first row again', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @doe');
    press(editor, 'Enter', { shiftKey: true });
    popup().querySelector<HTMLButtonElement>('.citation-suggest-chip')!.click();
    expect(picker(editor).picked).toEqual([]);
    expect(picker(editor).index).toBe(0);
  });

  it("each add button names its reference, and keeps that name when it's pressed", async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @');
    const add = () => rows()[1]!.querySelector<HTMLButtonElement>('.citation-suggest-add')!;
    const name = `Add ${referenceShortLabel(doe)} to this citation`;
    expect(add().getAttribute('aria-label')).toBe(name);
    expect(add().getAttribute('aria-pressed')).toBe('false');

    add().click();
    expect(add().getAttribute('aria-label')).toBe(name);
    expect(add().getAttribute('aria-pressed')).toBe('true');
  });

  it('stays shut, and edits nothing, in a document you can only view', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @smi');
    expect(popup().style.display).toBe('block');

    editor.setEditable(false);
    expect(popup().style.display).toBe('none');
    expect(press(editor, 'Enter').defaultPrevented).toBe(false);
    expect(commitActiveSuggestion(editor.view, 'smith2020')).toBe(false);
    expect(pickSuggestion(editor.view, 'doe2019')).toBe(false);
    expect(citations(editor)).toHaveLength(0);
    expect(editor.getText()).toBe('see @smi');
  });

  it('lets a cluster wrap, and keeps a single citation on one line', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('see @smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('doe');
    press(editor, 'Enter');
    editor.commands.insertContent(' and @smi');
    press(editor, 'Enter');

    const [cluster, single] = Array.from(editor.view.dom.querySelectorAll('.citation-inline'));
    expect(cluster!.hasAttribute('data-cluster')).toBe(true);
    expect(single!.hasAttribute('data-cluster')).toBe(false);
  });

  it('gives the editor its focus back after a button in the popup', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@');
    (editor.view.dom as HTMLElement).blur();
    expect(editor.view.hasFocus()).toBe(false);

    rows()[0]!.querySelector<HTMLButtonElement>('.citation-suggest-add')!.click();
    expect(editor.view.hasFocus()).toBe(true);
  });

  it('stays open, showing the picked references, when nothing matches', async () => {
    const editor = await appEditor();
    editor.commands.insertContent('@smi');
    press(editor, 'Enter', { shiftKey: true });
    editor.commands.insertContent('zzz');

    expect(popup().style.display).toBe('block');
    expect(popup().querySelectorAll('.citation-suggest-chip')).toHaveLength(1);
    expect(popup().querySelector('.citation-suggest-empty')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });
});
