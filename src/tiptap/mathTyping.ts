/**
 * Typing equations: `$…$` in a line, `$$…$$` on its own.
 *
 * - `$…$` is an equation when no space touches either dollar sign from the
 *   inside, so prices stay text: "$5 and then $10". So do an amount in another
 *   dollar (US$5), a range ($5-$10) and a path ($HOME/$USER).
 * - An equation may touch the word before it, as in CO$_2$, 5$\times$3 and
 *   p$<$0.05, when it can't be a price or part of a name.
 * - `$$…$$` needs both closing dollar signs. With one, the line stays as typed
 *   until the second comes.
 * - `\$` is a dollar sign, not the start or end of an equation.
 *
 * The last dollar sign goes in as typed and the equation replaces the text in a
 * change of its own, so undo right after gives back what was typed.
 */

import { Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import { yUndoPluginKey } from 'y-prosemirror';

/** An equation someone finished typing. */
export interface TypedEquation {
  latex: string;
  /** On its own line (`$$…$$`) rather than in the text (`$…$`). */
  display: boolean;
  /** Where its first dollar sign is in the text before the caret. */
  from: number;
}

/** Stands for each inline atom (an equation, a citation, a file, a line break): one character, as it takes one position. */
const ATOM = '￼';

/** The dollar signs in `before` that aren't escaped, past the last atom. Null when the next character typed is escaped. */
function dollarSigns(before: string): number[] | null {
  const found: number[] = [];
  for (let i = before.lastIndexOf(ATOM) + 1; i < before.length; i++) {
    if (before[i] === '\\') {
      i++;
      if (i === before.length) return null;
    } else if (before[i] === '$') {
      found.push(i);
    }
  }
  return found;
}

/**
 * What the next price, path or quotation cuts off: `5-`, `5/kg–`, `5,`,
 * `HOME/`, `SRC" "`, `a' and '`, `5 or US`, or a bracket left open, `5 (A`.
 */
const CUT_OFF = /^\d[\w.,/]*[-–—+=,;]$|[/:"“‘]$|\s'$|\bUS$|.\([^()\]]*$/;

/** Signs of an equation, whatever it touches: a command (`\$` is a dollar sign), a superscript, a subscript, or symbols alone. */
const SURELY_MATHS = /\\[^$]|[\^_]|^[^\p{L}\p{N}]+$/u;

/** The equation a `$` typed after `before` completes, or null. */
export function equationTyped(before: string): TypedEquation | null {
  const signs = dollarSigns(before);
  if (!signs) return null;
  const [last, second, third, fourth] = [...signs].reverse();
  if (last === undefined) return null;

  if (last === before.length - 1) {
    // `$$…$` so far, and this is the second closing one.
    if (second === undefined || third !== second - 1 || fourth === third - 1) return null;
    const latex = before.slice(second + 1, last).trim();
    return latex ? { latex, display: true, from: third } : null;
  }

  // `$…` so far. After `$$…` this is only the first closing one.
  if (second === last - 1) return null;
  const latex = before.slice(last + 1);
  if (/^\s|\s$/.test(latex) || CUT_OFF.test(latex)) return null;
  // After a letter or a digit, the dollar sign may be a price's: US$5, 5$/10$.
  if (last > 0 && /[\p{Script=Latin}\d]/u.test(before[last - 1]!) && !SURELY_MATHS.test(latex)) return null;
  return { latex, display: false, from: last };
}

/** Put an equation in the line, in place of `start` to `end`. Null where the line can't hold one. */
function setInLine(state: EditorState, start: number, end: number, latex: string): Transaction | null {
  const $start = state.doc.resolve(start);
  const type = state.schema.nodes['mathInline']!;
  if (!$start.parent.canReplaceWith($start.index(), state.doc.resolve(end).indexAfter(), type)) return null;
  // The equation carries no marks, and typing takes its marks from what's before it: keep the text's.
  const marks = state.storedMarks ?? state.selection.$from.marks();
  return state.tr.replaceWith(start, end, type.create({ latex })).setStoredMarks(marks);
}

/**
 * Put an equation on its own line, in place of `start` to `end`: the text
 * before it stays in its block, the text after it goes in one below, and so
 * does the caret. Null where the block can't be split (a caption).
 */
function setOnItsOwn(state: EditorState, start: number, end: number, latex: string): Transaction | null {
  const $start = state.doc.resolve(start);
  const block = $start.parent;
  const holder = $start.node(-1);
  const index = $start.index(-1);
  const before = block.content.cut(0, $start.parentOffset);
  const after = block.content.cut($start.parentOffset + end - start);

  const above: PMNode[] = before.size > 0 ? [block.copy(before)] : [];
  const equation = state.schema.nodes['mathBlock']!.create({ latex });
  const below: PMNode[] = [];
  if (after.size > 0) {
    // `BlockIdExtension` gives the second of two halves an id of its own.
    below.push(block.copy(after));
  } else {
    const next = holder.maybeChild(index + 1);
    if (!(next?.type.name === 'paragraph' && next.content.size === 0)) below.push(state.schema.nodes['paragraph']!.create());
  }

  const fits = (nodes: PMNode[]) => holder.canReplace(index, index + 1, Fragment.from(nodes));
  if (above.length === 0 && !fits([equation, ...below])) {
    // A list item opens with a line of text.
    above.push(block.copy(Fragment.empty));
  }
  const nodes = [...above, equation, ...below];
  if (!fits(nodes)) return null;

  const tr = state.tr.replaceWith($start.before(), $start.after(), nodes);
  const equationEnd = $start.before() + Fragment.from([...above, equation]).size;
  return tr.setSelection(TextSelection.create(tr.doc, equationEnd + 1));
}

/** Turns what's typed between dollar signs into equations. */
export function mathTyping(): Plugin {
  return new Plugin({
    key: new PluginKey('mathTyping'),
    props: {
      handleTextInput(view, from, to, text) {
        if (text !== '$') return false;
        const { doc, schema, storedMarks } = view.state;
        const $from = doc.resolve(from);
        if (!$from.parent.isTextblock || $from.parent.type.spec.code) return false;
        const before = $from.parent.textBetween(0, $from.parentOffset, undefined, ATOM);
        const typed = equationTyped(before);
        if (!typed) return false;
        const code = schema.marks['code'];
        if (code && (doc.rangeHasMark($from.start() + typed.from, from, code) || code.isInSet(storedMarks ?? []))) return false;

        // As typed, first: this is what undo goes back to.
        view.dispatch(view.state.tr.insertText('$', from, to).scrollIntoView());
        const { state } = view;
        const end = state.selection.from;
        const source = `${before.slice(typed.from)}$`;
        const start = end - source.length;
        if (start < 0 || state.doc.textBetween(start, end, undefined, ATOM) !== source) return true;
        const tr = typed.display ? setOnItsOwn(state, start, end, typed.latex) : setInLine(state, start, end, typed.latex);
        if (!tr) return true;
        // A step of its own, in ProseMirror's history and in the shared editor's (Yjs):
        // apart from what came before it, and from what is typed next.
        const shared = yUndoPluginKey.getState(state) as { undoManager?: { stopCapturing(): void } } | undefined;
        shared?.undoManager?.stopCapturing();
        view.dispatch(closeHistory(tr).scrollIntoView());
        shared?.undoManager?.stopCapturing();
        view.dispatch(closeHistory(view.state.tr));
        return true;
      },
    },
  });
}
