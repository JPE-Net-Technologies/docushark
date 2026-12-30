/**
 * Prose schema registry (JP-193).
 *
 * The CRDT-native prose write primitive (`YjsDocument.setProse`/`appendProse`)
 * must build ProseMirror nodes with the SAME schema the live editor uses, so
 * `updateYFragment` diffs them into the shared `prose:<pageId>` fragment exactly
 * as a typed edit would. But that schema is defined by the editor's Tiptap
 * extensions — some (EmbeddedGroup) pull React + UI components, and the whole
 * stack (katex, nspell) is deliberately lazy-loaded out of the main bundle.
 *
 * Statically importing the extensions into the collaboration layer would invert
 * layering and drag UI/heavy deps into headless code. So the prose chunk
 * *registers* its built schema when it loads (see `TiptapEditor.tsx`), and the
 * collaboration layer reads it here — the same seam as `registerAutoSaveFlush` /
 * `registerTokenRefresher`.
 *
 * Consequence: a programmatic prose write requires the prose chunk to have
 * loaded (an editor shown at least once). That holds while the only writers are
 * editor-adjacent; a future pre-editor injector must ensure the chunk is
 * imported first.
 */
import type { JSONContent } from '@tiptap/core';
import { DOMParser as PMDOMParser, type Schema } from '@tiptap/pm/model';

let proseSchema: Schema | null = null;

/** Register the editor's ProseMirror schema (called from the prose chunk at load). */
export function registerProseSchema(schema: Schema): void {
  proseSchema = schema;
}

/** True once a schema has been registered. */
export function hasProseSchema(): boolean {
  return proseSchema !== null;
}

/**
 * The registered prose schema. Throws if called before registration — a
 * programmatic prose write before the editor schema is wired is a bug, not a
 * silent no-op to swallow.
 */
export function getProseSchema(): Schema {
  if (!proseSchema) {
    throw new Error(
      '[proseSchema] no schema registered — the prose chunk must load (an editor shown) ' +
        'before a programmatic prose write (JP-193)',
    );
  }
  return proseSchema;
}

/**
 * The prose schema, loading the prose chunk first if no editor has been shown.
 * For code that reads prose before any editor exists, such as a queued save
 * replayed at start (DSK-320): the chunk registers its schema as it loads. The
 * import is dynamic, so nothing heavy joins the main bundle.
 */
export async function ensureProseSchema(): Promise<Schema> {
  if (!proseSchema) {
    const [{ extensions }, { getSchema }] = await Promise.all([import('../ui/TiptapEditor'), import('@tiptap/core')]);
    // The chunk registers its schema as it loads; a chunk loaded before (and
    // its schema cleared since) doesn't run again, so register it here too.
    if (!proseSchema) registerProseSchema(getSchema(extensions));
  }
  return getProseSchema();
}

/** Test-only: clear the registered schema between cases. */
export function __resetProseSchemaForTests(): void {
  proseSchema = null;
}

/** Parse prose HTML with the registered editor schema (lenient: it's fitted to the schema, and throws only if no editor has loaded). */
export function proseJsonFromHtml(html: string): JSONContent {
  const dom = new window.DOMParser().parseFromString(html, 'text/html');
  return PMDOMParser.fromSchema(getProseSchema()).parse(dom.body).toJSON() as JSONContent;
}
