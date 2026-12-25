/**
 * Sanitizer for the two places that show stored HTML as markup (JP-496).
 *
 * Almost nothing in this app assigns document-derived HTML to `innerHTML` —
 * prose renders through the ProseMirror schema, which drops anything it does not
 * model, and `ProsePreview` is a non-editable Tiptap instance for exactly that
 * reason. One exception is a whiteboard note, which is typed into a plain
 * editable element and stored as that element's HTML. The other is the
 * bibliography node: its rendered entries are
 * cached in a `bibHtml` **attribute** so a reload shows them without waiting on
 * the async formatter, and the node view paints that cache with `innerHTML`.
 *
 * The value we *write* is safe — citation-js escapes reference metadata, so a
 * title of `<img src=x onerror=…>` comes back as `&#60;img …&#62;`. The value we
 * *read* is a different question: it arrives from the document, and a document
 * can be written by a collaborator, by an MCP agent, or by an import. The relay
 * stores the attribute escaped, so the HTML round-trip is fine — but the parse
 * hands back raw markup, and raw markup reaching `innerHTML` is stored XSS that
 * fires for every viewer of the document, including guests of a published one.
 *
 * So: sanitize on the way in. Each place has an allowlist of its own, not a
 * general-purpose HTML policy. The bibliography's is CSL's actual output
 * vocabulary — anything outside it is markup a bibliography had no business
 * containing.
 */

/** What stored HTML may hold in one of the places. */
interface Policy {
  /** Elements that stay. Everything else is unwrapped to its text. */
  tags: ReadonlySet<string>;
  attrs: ReadonlySet<string>;
  /** CSS properties that stay in a `style`. */
  css: ReadonlySet<string>;
  /** Elements that don't stay, but start a line: a plain `div` takes their place, or their lines would run together. */
  lines?: ReadonlySet<string>;
}

/** Elements CSL styles emit. */
const ALLOWED_TAGS = new Set([
  'DIV',
  'SPAN',
  'P',
  'I',
  'EM',
  'B',
  'STRONG',
  'U',
  'SUP',
  'SUB',
  'SMALL',
  'BR',
  'A',
  'UL',
  'OL',
  'LI',
]);

/**
 * Attributes worth keeping. `class` and `data-csl-entry-id` carry the CSL
 * layout hooks the stylesheet targets; `href` is allowed only after a scheme
 * check, and `style` only after a per-declaration filter (below).
 */
const ALLOWED_ATTRS = new Set(['class', 'data-csl-entry-id', 'href', 'style']);

/** Only these schemes may appear in an `href`. */
const SAFE_HREF = /^(https?:|mailto:|tel:|#)/i;

/** And in a picture's `src`: a picture runs nothing, whatever its format. */
const SAFE_SRC = /^(https?:|blob:|data:image\/)/i;

/**
 * CSS properties citeproc's HTML formatter actually emits, and the only ones a
 * bibliography needs.
 *
 * `style` was originally dropped outright here, which is the safe-looking
 * choice and the wrong one: citeproc emits `style` for *real formatting*
 * (`citeproc_commonjs.js` — `@font-variant/small-caps`,
 * `@text-decoration/underline`, the `white-space:nowrap` wrapper around thin
 * spaces). Stripping it silently degrades every CSL style that uses small-caps
 * or underlining. APA — the default, and the one it is easiest to test with —
 * uses none of them, so the loss would not have shown up in casual checking.
 *
 * The value filter is what makes keeping `style` safe: layout and paint
 * properties never reach the DOM, so it cannot be used to position an overlay
 * over the page or to smuggle a `url(…)`.
 */
const ALLOWED_CSS_PROPS = new Set([
  'font-variant',
  'font-style',
  'font-weight',
  'text-decoration',
  'white-space',
  'vertical-align',
]);

/**
 * Values that must never survive, whatever property carries them: `url(` pulls
 * a resource, and `expression(` is a legacy script vector. Scheme text is
 * checked too, since a value can carry one without `url(`. A backslash starts an
 * escape, which can spell any of these.
 */
const HOSTILE_CSS_VALUE = /url\s*\(|expression\s*\(|javascript:|vbscript:|\\/i;

const BIBLIOGRAPHY: Policy = { tags: ALLOWED_TAGS, attrs: ALLOWED_ATTRS, css: ALLOWED_CSS_PROPS };

/**
 * A whiteboard note holds what a browser makes of typing, of the note's own
 * buttons, and of a paste: formatting, lists, links, a table, a picture. All of
 * that stays, with how the text looks. What would place it elsewhere on the
 * page doesn't, nor `class` and `id`, which would take on the app's own styles.
 */
const NOTE: Policy = {
  tags: new Set([
    ...ALLOWED_TAGS,
    'S', 'STRIKE', 'DEL', 'INS', 'MARK', 'FONT', 'CODE', 'PRE', 'KBD', 'BLOCKQUOTE', 'HR', 'IMG',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DL', 'DT', 'DD',
    'TABLE', 'CAPTION', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD',
  ]),
  attrs: new Set([
    'href', 'src', 'alt', 'title', 'width', 'height', 'color', 'face', 'size', 'align', 'dir', 'lang', 'start',
    'type', 'value', 'colspan', 'rowspan', 'style',
  ]),
  css: new Set([
    ...ALLOWED_CSS_PROPS,
    'color', 'background-color', 'font-size', 'font-family', 'line-height', 'letter-spacing',
    'text-align', 'text-decoration-line', 'text-decoration-style', 'text-decoration-color', 'list-style-type',
  ]),
  lines: new Set([
    'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'ASIDE', 'HGROUP', 'SEARCH', 'ADDRESS', 'FIGURE', 'FIGCAPTION',
    'DETAILS', 'SUMMARY', 'DIALOG', 'CENTER', 'FORM', 'FIELDSET', 'LEGEND', 'MENU', 'DIR', 'OPTGROUP', 'OPTION', 'LISTING', 'XMP',
  ]),
};

/** `background: yellow` is how Word and Excel write a highlight. The colour stays, and nothing else of a background. */
const BACKGROUND_COLOR = /^background\s*:\s*(#[\da-f]{3,8}|[a-z]+|rgba?\([\d\s.,%/]+\))$/i;

/**
 * Keep only the declarations the place legitimately uses. Returns an empty
 * string when nothing survives, which the caller treats as "drop the attribute".
 */
function filterStyle(value: string, allowed: ReadonlySet<string>): string {
  return value
    .split(';')
    .map((decl) => decl.trim().replace(BACKGROUND_COLOR, 'background-color: $1'))
    .filter((decl) => {
      const at = decl.indexOf(':');
      if (at < 0) return false;
      const prop = decl.slice(0, at).trim().toLowerCase();
      const val = decl.slice(at + 1).trim();
      return allowed.has(prop) && val.length > 0 && !HOSTILE_CSS_VALUE.test(val);
    })
    .join('; ');
}

/** Strip `html` down to the bibliography subset. */
export function sanitizeBibliographyHtml(html: string): string {
  return sanitize(html, BIBLIOGRAPHY);
}

/** Strip a whiteboard note's `html` down to formatted text, tables and pictures. */
export function sanitizeNoteHtml(html: string): string {
  return sanitize(html, NOTE);
}

/**
 * Read from the prototypes, because markup can stand in for the properties
 * themselves: with `<input name="childNodes">` in a form, `form.childNodes` is
 * that input, and an image named `body` is `doc.body`.
 */
const getter = (prototype: object, name: string) => Object.getOwnPropertyDescriptor(prototype, name)!.get!;
const bodyOf = getter(Document.prototype, 'body');
const childNodesOf = getter(Node.prototype, 'childNodes');

/**
 * Parsed with `DOMParser` into a **detached, inert document**: scripts do not
 * run and `src` attributes do not fetch, so the parse itself is not the moment
 * of danger — assigning the result to a live `innerHTML` would be.
 */
const parse = (html: string) => bodyOf.call(new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')) as HTMLElement;

/**
 * What may stay is copied into a second such document. Nothing of the parsed
 * one is handed on, so whatever the walk misreads there can only be missing.
 */
function sanitize(html: string, policy: Policy): string {
  const parsed = parse(html);
  const kept = parse('');
  try {
    copy(parsed, kept, policy);
  } catch {
    // Nested deeper than calls can go: the parsers stop at some 500 elements,
    // but `<b><div></b>` over and over gets past that. Its text, then.
    kept.textContent = parsed.textContent;
  }
  return kept.innerHTML;
}

function copy(from: Node, to: Element, policy: Policy): void {
  for (const node of childNodesOf.call(from) as NodeListOf<ChildNode>) {
    if (node instanceof Text) {
      to.append(node.data);
      continue;
    }
    // Comments and anything else exotic carry no content.
    if (!(node instanceof Element)) continue;

    const tag = node instanceof HTMLFormElement ? 'FORM' : node.tagName;
    if (!policy.tags.has(tag)) {
      // Unwrap rather than delete: a disallowed wrapper should not take the
      // text inside it. `<script>`/`<style>` are the exception — their "text"
      // is code, and unwrapping would paint it as visible content. (Inside an
      // `<svg>` their names are lowercase.)
      if (/^(script|style)$/i.test(tag)) continue;
      copy(node, policy.lines?.has(tag) ? to.appendChild(to.ownerDocument.createElement('div')) : to, policy);
      continue;
    }

    const el = to.ownerDocument.createElement(tag);
    // By name: an object for each of many thousand attributes takes seconds to make.
    for (const name of node.getAttributeNames()) {
      // Every `on*` handler goes, checked BEFORE the allowlist and independent
      // of it. The allowlist alone would already drop these, but the allowlist
      // is the line someone edits when they need one more attribute — and
      // "add the attribute you need" is a much easier mistake to make than
      // "delete the handler check". Two independent reasons for a handler to
      // die is the right number.
      if (name.startsWith('on') || !policy.attrs.has(name)) continue;
      const value = node.getAttribute(name) ?? '';
      if (name === 'href' && !SAFE_HREF.test(value.trim())) continue;
      if (name === 'src' && !SAFE_SRC.test(value.trim())) continue;
      const kept = name === 'style' ? filterStyle(value, policy.css) : value;
      if (kept || name !== 'style') el.setAttribute(name, kept);
    }
    to.append(el);
    copy(node, el, policy);
  }
}
