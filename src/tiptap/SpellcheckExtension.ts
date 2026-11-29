import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { SpellcheckService } from '../services/SpellcheckService';
import { findMisspellings } from '../services/spellTokens';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { Node as PMNode } from '@tiptap/pm/model';

export const SPELLCHECK_PLUGIN_KEY = new PluginKey<DecorationSet>('spellcheck');
const RECHECK_DEBOUNCE_MS = 500;

const isKnown = (word: string) => !SpellcheckService.isMisspelled(word);

function buildDecorations(doc: PMNode): DecorationSet {
  // Only the built-in checker draws decorations. In `system` mode the native
  // browser spellcheck does the work; `off` disables spelling entirely. (Gating
  // here — not in SpellcheckService — keeps the service pure for the popover.)
  if (useUIPreferencesStore.getState().appearancePrefs.spellcheck !== 'custom') {
    return DecorationSet.empty;
  }
  if (!SpellcheckService.isReady()) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || typeof node.text !== 'string') return;
    const parent = doc.resolve(pos).parent;
    if (parent.type.name === 'codeBlock') return;
    if (node.marks.some((m) => m.type.name === 'code' || m.type.name === 'link')) return;

    // Which words are checked (hyphen parts, possessives, no web addresses or
    // identifiers) is findMisspellings' call (DSK-92).
    for (const error of findMisspellings(node.text, isKnown)) {
      decorations.push(
        Decoration.inline(pos + error.from, pos + error.to, {
          class: 'spellcheck-error',
          nodeName: 'span',
        }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
}

export const SpellcheckExtension = Extension.create({
  name: 'spellcheck',

  onCreate() {
    // Read-only surfaces (guest ProsePreview, viewer-role collab) never prep
    // the dictionary or draw squiggles — a reader gets a clean page, and the
    // preview's recreate-per-render can't burn a full-doc scan each tick.
    // A later editability flip re-enters through useProseEditorChrome's
    // editability effect, which runs this same prepare-then-rebuild.
    if (!this.editor.isEditable) return;
    void SpellcheckService.prepare().then(() => {
      if (this.editor.isDestroyed) return;
      const view = this.editor.view;
      const decorations = buildDecorations(view.state.doc);
      view.dispatch(view.state.tr.setMeta(SPELLCHECK_PLUGIN_KEY, decorations));
    });
  },

  addProseMirrorPlugins() {
    // Every surface below gates on live editability, so a mid-session flip
    // (JP-370 promotion/demotion via setEditable) takes effect without a
    // remount — the `decorations` prop gate alone already blanks a demoted
    // editor on its next render.
    const editor = this.editor;
    let timer: ReturnType<typeof setTimeout> | null = null;

    return [
      new Plugin<DecorationSet>({
        key: SPELLCHECK_PLUGIN_KEY,
        state: {
          // (During construction `editor.view` isn't assigned yet, so this
          // reads false even for editable editors — their initial pass comes
          // from `onCreate` above, which runs once the view exists.)
          init: (_config, state) =>
            editor.isEditable ? buildDecorations(state.doc) : DecorationSet.empty,
          apply: (tr, value) => {
            const meta = tr.getMeta(SPELLCHECK_PLUGIN_KEY) as DecorationSet | undefined;
            if (meta) return meta;
            if (tr.docChanged) return value.map(tr.mapping, tr.doc);
            return value;
          },
        },
        view: (view) => {
          const schedule = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
              // Checked at fire time, not schedule time — editability can
              // flip inside the debounce window.
              if (!editor.isEditable) return;
              const decorations = buildDecorations(view.state.doc);
              view.dispatch(view.state.tr.setMeta(SPELLCHECK_PLUGIN_KEY, decorations));
            }, RECHECK_DEBOUNCE_MS);
          };
          return {
            update: (_v, prevState) => {
              if (prevState.doc !== view.state.doc) schedule();
            },
            destroy: () => {
              if (timer) clearTimeout(timer);
            },
          };
        },
        props: {
          decorations(state) {
            if (!editor.isEditable) return DecorationSet.empty;
            return SPELLCHECK_PLUGIN_KEY.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

/**
 * Force a fresh spellcheck pass — call after the document's custom dictionary changes.
 */
export function rebuildSpellcheck(view: import('@tiptap/pm/view').EditorView): void {
  const decorations = buildDecorations(view.state.doc);
  view.dispatch(view.state.tr.setMeta(SPELLCHECK_PLUGIN_KEY, decorations));
}
