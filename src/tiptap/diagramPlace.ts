/**
 * Where a diagram goes in the writing, and where the caret goes once one is put
 * in or taken out.
 */
import type { Node as ProseMirrorNode, NodeType, ResolvedPos } from '@tiptap/pm/model';
import { TextSelection, type Selection, type Transaction } from '@tiptap/pm/state';

/**
 * Attributes stored on embedded group nodes.
 */
export interface EmbeddedGroupAttrs {
  /** The group ID referencing a GroupShape in documentStore */
  groupId: string;
  /** Optional display name for the group (for accessibility) */
  groupName?: string;
}

export const isEmptyLine = (node: ProseMirrorNode | null | undefined): boolean =>
  node?.type.name === 'paragraph' && node.content.size === 0;

/**
 * Where a diagram goes when the caret is at `$at`: in place of an empty line,
 * or after the paragraph it's in, at that paragraph's own level (so inside a
 * callout or a table cell). Never inside a sentence.
 */
export function diagramPlace($at: ResolvedPos, type: NodeType): { from: number; to: number } | null {
  const here = $at.index();
  if (!$at.parent.inlineContent && $at.parent.canReplaceWith(here, here, type)) return { from: $at.pos, to: $at.pos };
  for (let depth = $at.depth; depth > 0; depth--) {
    const container = $at.node(depth - 1);
    const index = $at.index(depth - 1);
    const to = $at.after(depth);
    if (isEmptyLine($at.node(depth)) && container.canReplaceWith(index, index + 1, type)) return { from: $at.before(depth), to };
    if (container.canReplaceWith(index + 1, index + 1, type)) return { from: to, to };
  }
  return null;
}

/**
 * Put a diagram in place of what's between two positions, with a line after it
 * to go on writing on when nothing else follows it there. Returns the position
 * after the diagram.
 */
export function placeDiagram(tr: Transaction, { from, to }: { from: number; to: number }, attrs: EmbeddedGroupAttrs): number {
  const { embeddedGroup, paragraph } = tr.doc.type.schema.nodes;
  const diagram = embeddedGroup!.create(attrs);
  tr.replaceWith(from, to, diagram);
  const after = from + diagram.nodeSize;
  if (!tr.doc.resolve(after).nodeAfter) tr.insert(after, paragraph!.create());
  return after;
}

/**
 * Leave the caret on `text`, or, where there's no text to put it on, on a new
 * line after the diagram that ends at `after`. A diagram, a rule or an image
 * left selected is replaced by the next letter typed.
 */
export function leaveCaret(tr: Transaction, after: number, text: Selection | null): void {
  if (!text) tr.insert(after, tr.doc.type.schema.nodes['paragraph']!.create());
  tr.setSelection(text ?? TextSelection.create(tr.doc, after + 1));
}
