/**
 * CitationSuggestion — inline `@`-trigger autocomplete for citations (JP-89
 * delight slice).
 *
 * Typing `@` (at a word boundary) in prose opens a small dropdown of the
 * document's references, filtered live by what you type after the `@`; picking
 * one replaces the `@query` token with a `citationInline` node. It is the
 * pandoc-style `@citekey` affordance, the fast path next to the toolbar's
 * "Insert Citation" dialog. Shift+Enter, or a row's add button, adds a reference
 * and keeps the picker open, so one citation can cite several (a cluster,
 * DSK-239); the picked ones show above the list, each a button that takes it out.
 *
 * Implemented as a hand-rolled ProseMirror suggestion plugin (no
 * `@tiptap/suggestion` / tippy dependency — keeping the AGPL bundle lean, the
 * same reasoning as the relay hand-rolling SigV4 over the AWS SDK). The popup is
 * an imperative DOM element managed by the plugin's `view`, so it works
 * identically in both prose editors (local `TiptapEditor` and the relay
 * `CollaborativeProseEditor`) — they share this extension via
 * `sharedProseExtensions`. References are read live from `referenceStore`, the
 * same source the citation nodeViews render from.
 */

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { CSLItem } from '../types/Citation';
import { useReferenceStore } from '../store/referenceStore';
import { referencePreview, referenceShortLabel } from '../services/citations/preview';
import { citationAttrsFor } from './CitationExtension';
import './CitationSuggestion.css';

/** Max rows shown in the dropdown (the filtered library can be large). */
const MAX_RESULTS = 8;

/** Plugin state. `from === null` means inactive. */
interface SuggestionState {
  /** Doc position of the trigger `@`, or `null` when inactive. */
  from: number | null;
  /** Doc position of the caret (end of the `@query` token). */
  to: number;
  /** The query typed after `@` (may be empty). */
  query: string;
  /**
   * Highlighted row index into the filtered results; -1 for none. Nothing is
   * highlighted once references are picked and nothing is typed (see
   * `startIndex`), until the user types or uses the arrows.
   */
  index: number;
  /** True once the user dismissed (Escape) this token — stays closed until it changes. */
  closed: boolean;
  /**
   * The references added so far (Shift+Enter, or a row's add button), in
   * order. Enter inserts one citation of all of them and the highlighted one:
   * a cluster when there are several (DSK-239).
   */
  picked: string[];
}

type SuggestionMeta = { type: 'move'; dir: 1 | -1 } | { type: 'close' } | { type: 'pick'; refId: string };

const INACTIVE: SuggestionState = { from: null, to: 0, query: '', index: 0, closed: false, picked: [] };

export const citationSuggestionKey = new PluginKey<SuggestionState>('citationSuggestion');

/**
 * Match a citation trigger at the end of the text preceding the caret. The
 * trigger is an `@` at a word boundary (start of block, or after whitespace /
 * an opening bracket), followed by the query (no whitespace, no second `@`).
 * Returns the query and the offset of the `@` within `textBefore`, or `null`.
 *
 * Exported for unit testing — the rest of the plugin is DOM/PM-coupled.
 */
export function matchCitationTrigger(textBefore: string): { query: string; from: number } | null {
  // `(?:^|[\s(\[])` — `@` must open a token, so it won't fire inside an email.
  const m = /(?:^|[\s([])@([^\s@]*)$/.exec(textBefore);
  if (!m) return null;
  const query = m[1] ?? '';
  // `m.index` points at the boundary char (or -1-ish at string start); the `@`
  // sits at the end of the matched prefix, i.e. matchEnd - query.length - 1.
  const from = m.index + m[0].length - query.length - 1;
  return { query, from };
}

/** Filter the library by `query` (matched against the shared preview label). */
export function filterReferences(items: CSLItem[], query: string, limit = MAX_RESULTS): CSLItem[] {
  const q = query.trim().toLowerCase();
  const matched = q
    ? items.filter((r) => referencePreview(r).toLowerCase().includes(q) || r.id.toLowerCase().includes(q))
    : items;
  return matched.slice(0, limit);
}

function listReferences(): CSLItem[] {
  return useReferenceStore.getState().listReferences();
}

/**
 * The highlight a token starts with: the first row, except once references are
 * picked and nothing is typed. Then nothing is highlighted, so Enter inserts
 * exactly the picked references: the first row would be the library's first
 * entry, which nobody chose.
 */
function startIndex(query: string, picked: string[]): number {
  return query === '' && picked.length > 0 ? -1 : 0;
}

/** The references currently offered for `state` (empty when inactive). */
function resultsFor(state: SuggestionState): CSLItem[] {
  if (state.from === null || state.closed) return [];
  return filterReferences(listReferences(), state.query);
}

/**
 * Commit the highlighted (or explicitly given) reference, with any picked
 * before it: replace the `@query` token with one `citationInline` node. Returns
 * true when a citation was inserted. Shared by the Enter/Tab keybinding and the
 * popup's click handler.
 */
export function commitActiveSuggestion(view: EditorView, refId?: string): boolean {
  const state = citationSuggestionKey.getState(view.state);
  // A document you can only view never gets a citation from here.
  if (!view.editable || !state || state.from === null) return false;
  const citation = view.state.schema.nodes['citationInline'];
  if (!citation) return false;

  const chosen = refId ?? resultsFor(state)[state.index]?.id;
  const refIds = chosen && !state.picked.includes(chosen) ? [...state.picked, chosen] : state.picked;
  if (refIds.length === 0) return false;

  const node = citation.create(citationAttrsFor(refIds));
  const tr = view.state.tr.replaceWith(state.from, state.to, node);
  tr.setMeta(citationSuggestionKey, { type: 'close' } satisfies SuggestionMeta);
  view.dispatch(tr);
  view.focus();
  return true;
}

/**
 * Add the highlighted (or given) reference to the citation being built, or take
 * it out when it's already there. Adding clears what was typed after the `@`,
 * so the whole library shows for the next reference. Returns true when the
 * picker took it.
 */
export function pickSuggestion(view: EditorView, refId?: string): boolean {
  const state = citationSuggestionKey.getState(view.state);
  if (!view.editable || !state || state.from === null) return false;
  const chosen = refId ?? resultsFor(state)[state.index]?.id;
  if (!chosen) return false;

  const tr = view.state.tr;
  if (!state.picked.includes(chosen)) tr.delete(state.from + 1, state.to);
  tr.setMeta(citationSuggestionKey, { type: 'pick', refId: chosen } satisfies SuggestionMeta);
  view.dispatch(tr);
  view.focus();
  return true;
}

/**
 * The `@` token at the caret once `tr` applies. The same token as before keeps
 * what the user did with it: the picked references, and while the query
 * stands, the highlight and a dismissal. It's the same token when this
 * transaction's steps put it here (typing in it, an edit before it). A
 * collaborator's change arrives through y-prosemirror as a replace of the
 * whole document, which takes every position with it: then it's the same
 * token if its query is unchanged.
 */
function tokenAt(tr: Transaction, value: SuggestionState, newState: EditorState): SuggestionState {
  const sel = newState.selection;
  if (!sel.empty || !sel.$from.parent.isTextblock) return INACTIVE;
  const $from = sel.$from;
  // Inline atoms (e.g. an existing citation) count as one placeholder char
  // so positions stay aligned with the text offsets we match against.
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\uFFFC');
  const match = matchCitationTrigger(textBefore);
  if (!match) return INACTIVE;

  const from = $from.start() + match.from;
  const to = sel.from;
  const moved = value.from === null ? null : tr.mapping.mapResult(value.from);
  const same = moved !== null && (moved.deleted ? value.query === match.query : moved.pos === from);
  if (same && value.query === match.query) return { ...value, from, to };
  const picked = same ? value.picked : [];
  return { from, to, query: match.query, index: startIndex(match.query, picked), closed: false, picked };
}

function citationSuggestionPlugin(): Plugin<SuggestionState> {
  return new Plugin<SuggestionState>({
    key: citationSuggestionKey,

    state: {
      init: () => INACTIVE,
      apply(tr, value, _old, newState): SuggestionState {
        const meta = tr.getMeta(citationSuggestionKey) as SuggestionMeta | undefined;
        if (meta?.type === 'move') {
          if (value.from === null) return value;
          const len = resultsFor(value).length;
          if (len === 0) return value;
          // From no highlight, down goes to the first row and up to the last.
          if (value.index < 0) return { ...value, index: meta.dir === 1 ? 0 : len - 1 };
          return { ...value, index: (value.index + meta.dir + len) % len };
        }
        if (meta?.type === 'close') {
          // Escape, or the citation went in: the picked references go too.
          return value.from === null ? value : { ...value, closed: true, picked: [] };
        }

        const next = tokenAt(tr, value, newState);
        if (meta?.type === 'pick') {
          const { refId } = meta;
          const picked = next.picked.includes(refId) ? next.picked.filter((id) => id !== refId) : [...next.picked, refId];
          // Adding cleared the query, so nothing is highlighted now; taking one
          // out keeps whatever was typed, and its highlight.
          return { ...next, picked, index: next.query === '' ? startIndex('', picked) : next.index };
        }
        return next;
      },
    },

    props: {
      handleKeyDown(view, event) {
        const state = citationSuggestionKey.getState(view.state);
        if (!state || state.from === null || state.closed) return false;
        if (event.key === 'Escape') {
          view.dispatch(view.state.tr.setMeta(citationSuggestionKey, { type: 'close' } satisfies SuggestionMeta));
          return true;
        }
        // Only capture navigation/commit keys while the popup shows something:
        // references to pick, or references picked.
        const results = resultsFor(state);
        if (results.length === 0 && state.picked.length === 0) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          // Kept from the caret even with nothing to move through: leaving
          // the token would drop the picked references.
          if (results.length > 0) {
            const dir = event.key === 'ArrowDown' ? 1 : -1;
            view.dispatch(view.state.tr.setMeta(citationSuggestionKey, { type: 'move', dir } satisfies SuggestionMeta));
          }
          return true;
        }
        if (event.key === 'Enter' && event.shiftKey) {
          // Never a line break here: it would end the token, and with it the
          // picked references.
          pickSuggestion(view);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          return commitActiveSuggestion(view);
        }
        return false;
      },
    },

    view: (editorView) => new SuggestionPopup(editorView),
  });
}

/** Imperative dropdown rendered next to the caret while a trigger is active. */
class SuggestionPopup {
  private readonly dom: HTMLDivElement;
  private rendered = '';

  constructor(private readonly view: EditorView) {
    this.dom = document.createElement('div');
    this.dom.className = 'citation-suggest';
    this.dom.style.display = 'none';
    // Keep the editor selection on mousedown so a click doesn't blur/collapse.
    this.dom.addEventListener('mousedown', (e) => e.preventDefault());
    document.body.appendChild(this.dom);
    this.update();
  }

  update(): void {
    const state = citationSuggestionKey.getState(this.view.state);
    const results = state ? resultsFor(state) : [];
    // Never offered in a document you can only view: its buttons would edit it.
    if (!this.view.editable || !state || state.from === null || (results.length === 0 && state.picked.length === 0)) {
      this.hide();
      return;
    }
    // Cheap render gate: rebuild only when the visible set/selection changes.
    const signature = `${state.index}|${results.map((r) => r.id).join(',')}|${state.picked.join(',')}`;
    if (signature !== this.rendered) {
      this.renderList(results, state.index, state.picked);
      this.rendered = signature;
    }
    this.position(state.from);
  }

  private renderList(results: CSLItem[], index: number, picked: string[]): void {
    this.dom.replaceChildren();
    if (picked.length > 0) this.dom.appendChild(this.renderPicked(picked));
    if (results.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'citation-suggest-empty';
      empty.textContent = 'No matching references';
      this.dom.appendChild(empty);
    }
    results.forEach((ref, i) => {
      const isPicked = picked.includes(ref.id);
      const row = document.createElement('div');
      row.className = isPicked ? 'citation-suggest-row is-picked' : 'citation-suggest-row';

      const item = document.createElement('button');
      item.type = 'button';
      item.className = i === index ? 'citation-suggest-item is-active' : 'citation-suggest-item';
      item.textContent = referencePreview(ref);
      item.addEventListener('click', () => commitActiveSuggestion(this.view, ref.id));

      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'citation-suggest-add';
      add.setAttribute('aria-pressed', String(isPicked));
      // A toggle keeps one name and says its state with aria-pressed.
      add.setAttribute('aria-label', `Add ${referenceShortLabel(ref)} to this citation`);
      add.title = isPicked ? 'Take out of this citation' : 'Add to this citation (Shift+Enter)';
      add.textContent = isPicked ? '\u2713' : '+';
      add.addEventListener('click', () => pickSuggestion(this.view, ref.id));

      row.append(item, add);
      this.dom.appendChild(row);
    });
    const hint = document.createElement('div');
    hint.className = 'citation-suggest-hint';
    hint.textContent = 'Shift+Enter adds another reference';
    this.dom.appendChild(hint);
    this.dom.style.display = 'block';
  }

  /** The references picked so far, each a button that takes it out again. */
  private renderPicked(picked: string[]): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'citation-suggest-picked';
    const library = useReferenceStore.getState();
    for (const refId of picked) {
      const ref = library.getReference(refId);
      const name = ref ? referenceShortLabel(ref) : refId;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'citation-suggest-chip';
      chip.textContent = `${name} \u00d7`;
      chip.title = 'Take out of this citation';
      chip.setAttribute('aria-label', `Take ${name} out of this citation`);
      chip.addEventListener('click', () => pickSuggestion(this.view, refId));
      bar.appendChild(chip);
    }
    return bar;
  }

  private position(from: number): void {
    try {
      const coords = this.view.coordsAtPos(from);
      this.dom.style.left = `${Math.round(coords.left)}px`;
      this.dom.style.top = `${Math.round(coords.bottom + 4)}px`;
    } catch {
      // coordsAtPos can throw mid-transaction for a stale position; the next
      // update repositions, so just keep the popup where it is.
    }
  }

  private hide(): void {
    if (this.dom.style.display !== 'none') {
      this.dom.style.display = 'none';
      this.rendered = '';
    }
  }

  destroy(): void {
    this.dom.remove();
  }
}

/**
 * Tiptap extension wrapper. Added to `sharedProseExtensions` so both prose
 * editors get the `@` trigger; requires the `citationInline` node (also shared)
 * to be present in the schema.
 */
export const CitationSuggestion = Extension.create({
  name: 'citationSuggestion',
  addProseMirrorPlugins() {
    return [citationSuggestionPlugin()];
  },
});
