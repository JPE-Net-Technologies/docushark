import { DOMSerializer, type Schema } from '@tiptap/pm/model';
import type { YjsDocument } from './YjsDocument';

/** A writing page's text in a Y.Doc, in the markup that documents are saved with. Empty when it has none. */
export function proseHtml(shared: YjsDocument, pageId: string, schema: Schema): string {
  const prose = shared.getProse(pageId);
  if (!prose) return '';
  const out = document.createElement('div');
  out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(schema.nodeFromJSON(prose).content));
  return out.innerHTML;
}
