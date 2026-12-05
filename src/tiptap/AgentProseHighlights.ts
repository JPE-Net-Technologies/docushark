/**
 * Highlights on prose an agent just wrote (DSK-14, prose). The relay stamps each
 * block an MCP write creates, changes or moves in the document's `agentProse`
 * map: page id → { block id → ms }. Here such a block is tinted until someone on
 * this device puts the cursor in it, fading out over AGENT_HIGHLIGHT_MS as a
 * shape's highlight does, and the first block of each run of them carries an
 * "Agent" tag. A later write by the agent tints it again.
 *
 * View-only decorations: never in the document, so never in its HTML, an export
 * or a copy. A page in a document nobody shares has no stamps, so nothing shows.
 * Nothing shows either with the setting off (Appearance, `showAgentHighlights`),
 * as on the canvas, which also follows its rule there: what the person visits is
 * still marked seen, and only the drawing stops. Otherwise a block rewritten
 * while the marks were off came back tagged "Agent" when they were turned on.
 */
import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { ySyncPluginKey } from 'y-prosemirror';
import type * as Y from 'yjs';
import { AGENT_FADE_STEP_MS, fadeAlpha } from '../engine/agentHighlights';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { useSettingsStore } from '../store/settingsStore';
import { BLOCK_ID_TYPES } from '../utils/blockIds';

/** The Y.Doc map the relay stamps (`relay/src/sync/agent_prose.rs`). */
export const AGENT_PROSE_MAP = 'agentProse';

/** The transaction meta that asks for the highlights to be worked out again. */
const REFRESH = 'agentProseRefresh';

/** The seen store's key for a prose block; shapes use their own ids. */
export const proseSeenKey = (blockId: string): string => `prose:${blockId}`;

export interface AgentProseHighlightsOptions {
  /** The shared document; none for a document nobody shares. */
  ydoc: Y.Doc | null;
  /** The prose page this editor shows. */
  pageId: string | null;
  /** The clock (tests set it). */
  now: () => number;
}

/** `pageId`'s stamps: block id → when an agent wrote it. */
export function pageStamps(ydoc: Y.Doc, pageId: string): Record<string, number> {
  const value: unknown = ydoc.getMap(AGENT_PROSE_MAP).get(pageId);
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [id, at] of Object.entries(value as Record<string, unknown>)) {
    if (typeof at === 'number') out[id] = at;
  }
  return out;
}

interface Highlights {
  decorations: DecorationSet;
  /** Block id → its stamp, for the blocks tinted now. */
  active: Map<string, number>;
  /**
   * Whether the latest transaction was this editor's own. y-prosemirror
   * applies a remote change, and puts the cursor back after it, in a
   * transaction of its own: that move isn't anyone's here.
   */
  local: boolean;
}

const EMPTY: Highlights = { decorations: DecorationSet.empty, active: new Map(), local: false };

function tag(): HTMLElement {
  const el = document.createElement('span');
  el.className = 'agent-prose-tag';
  el.textContent = 'Agent';
  el.contentEditable = 'false';
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/** The tinted blocks of `doc`, and a tag on the first of each run of them. */
function highlights(doc: PmNode, stamps: Record<string, number>, now: number): Highlights {
  const ids = Object.keys(stamps);
  if (ids.length === 0) return EMPTY;
  const seen = useAgentSeenStore.getState().seen;
  const decorations: Decoration[] = [];
  const active = new Map<string, number>();
  let inRun = false;
  doc.descendants((node, pos) => {
    if (!BLOCK_ID_TYPES.includes(node.type.name)) return true;
    const id = node.attrs['id'] as string | null | undefined;
    const at = id ? stamps[id] : undefined;
    const alpha = id && at !== undefined ? fadeAlpha(at, now, seen[proseSeenKey(id)]) : 0;
    if (alpha > 0 && id && at !== undefined) {
      active.set(id, at);
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: 'agent-prose-changed',
          style: `--agent-alpha: ${alpha.toFixed(3)}`,
        }),
      );
      if (!inRun) decorations.push(Decoration.widget(pos + 1, tag, { side: -1, key: `agent-tag:${id}`, ignoreSelection: true }));
      inRun = true;
    } else {
      inRun = false;
    }
    return false; // a text block holds only inline content
  });
  return { decorations: DecorationSet.create(doc, decorations), active, local: false };
}

const key = new PluginKey<Highlights>('agentProseHighlights');

export const AgentProseHighlights = Extension.create<AgentProseHighlightsOptions>({
  name: 'agentProseHighlights',

  addOptions() {
    return { ydoc: null, pageId: null, now: () => Date.now() };
  },

  addProseMirrorPlugins() {
    const { ydoc, pageId, now } = this.options;
    if (!ydoc || !pageId) return [];
    const work = (doc: PmNode): Highlights => {
      const worked = highlights(doc, pageStamps(ydoc, pageId), now());
      return useSettingsStore.getState().showAgentHighlights
        ? worked
        : { ...worked, decorations: DecorationSet.empty };
    };

    return [
      new Plugin<Highlights>({
        key,
        state: {
          init: (_, state) => work(state.doc),
          apply: (tr, old) => {
            const next =
              tr.docChanged || tr.getMeta(REFRESH)
                ? work(tr.doc)
                : { ...old, decorations: old.decorations.map(tr.mapping, tr.doc) };
            // Remote: y-prosemirror's own transaction, or one another plugin
            // appended to it (Link's autolink, prosemirror-tables' fixTables).
            const root = (tr.getMeta('appendedTransaction') as Transaction | undefined) ?? tr;
            return { ...next, local: !root.getMeta(ySyncPluginKey) };
          },
        },
        props: {
          decorations: (state) => key.getState(state)?.decorations ?? DecorationSet.empty,
        },
        view(view) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let destroyed = false;
          const refresh = () => {
            if (destroyed || view.isDestroyed) return;
            view.dispatch(view.state.tr.setMeta(REFRESH, true).setMeta('addToHistory', false));
          };
          // While anything is tinted, it fades on its own: a refresh each step.
          const keepFading = (target: EditorView) => {
            clearTimeout(timer);
            timer = undefined;
            if ((key.getState(target.state)?.active.size ?? 0) > 0) timer = setTimeout(refresh, AGENT_FADE_STEP_MS);
          };
          // A stamp from the relay may arrive while y-prosemirror is updating
          // this editor: refresh after, never inside, that update.
          const stamps = ydoc.getMap(AGENT_PROSE_MAP);
          const onStamp = () => queueMicrotask(refresh);
          stamps.observe(onStamp);
          // The setting turned on or off: show or clear the highlights now.
          const unsubscribeSetting = useSettingsStore.subscribe((next, prev) => {
            if (next.showAgentHighlights !== prev.showAgentHighlights) queueMicrotask(refresh);
          });
          keepFading(view);

          return {
            update(updated, previous) {
              keepFading(updated);
              // The cursor in a tinted block, put there by someone here, marks it
              // seen: not one y-prosemirror put back after a remote change.
              if (!updated.hasFocus() || updated.state.selection.eq(previous.selection)) return;
              if (!key.getState(updated.state)?.local) return;
              const block = updated.state.selection.$head.parent;
              const id = block.attrs['id'] as string | null | undefined;
              const at = id ? key.getState(updated.state)?.active.get(id) : undefined;
              if (!id || at === undefined) return;
              useAgentSeenStore.getState().markSeen(proseSeenKey(id), at);
              queueMicrotask(refresh);
            },
            destroy() {
              destroyed = true;
              clearTimeout(timer);
              stamps.unobserve(onStamp);
              unsubscribeSetting();
            },
          };
        },
      }),
    ];
  },
});
