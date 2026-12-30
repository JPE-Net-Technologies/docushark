/**
 * Prose XSS regression battery (JP-496, restoring what JP-474 lost).
 *
 * JP-474's method section cites `src/ui/__redteam_prose_xss.test.tsx`, "14 tests
 * green", archived and ready to land with the fix. It does not exist — not in
 * either repo, not in git history, not in any surviving scratchpad. The serving-
 * layer fix shipped without it, so the OSS side had **no prose-XSS regression
 * test at all**.
 *
 * That was already worth restoring. JP-495 made it more so: the file chip puts a
 * **user-supplied filename** into HTML through two independent serializers — the
 * relay's `file_ref_html` and the editor's `renderHTML`. Both look correct;
 * neither was pinned.
 *
 * ## The three layers this covers
 *
 * 1. **The schema is the sanitizer.** Prose renders through ProseMirror, which
 *    can only build nodes its schema models. `<script>`, `<iframe>`, `onerror=`
 *    and friends are not in the schema, so they cannot survive a parse. This is
 *    the load-bearing property of the whole design, and it is exactly the kind
 *    of property that is true until someone adds a permissive node.
 * 2. **Attribute values that carry user text** — a filename, a citation label —
 *    must not be able to break out of the attribute they live in.
 * 3. **The places stored HTML is shown as markup**: the bibliography's
 *    `bibHtml` cache and a whiteboard note. See `sanitizeHtml.ts` for why those
 *    exceptions exist. Section 5 finds any other.
 *
 * Payloads are deliberately boring and well-known. The point is not novelty; it
 * is that each one is a shape a reviewer would expect to be covered, so an
 * absence is visible.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

import { getSchema } from '@tiptap/core';
import { DOMParser as PMDOMParser, DOMSerializer, type Schema } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';

import { sharedProseExtensions } from './TiptapEditor';
import { sanitizeBibliographyHtml, sanitizeNoteHtml } from '../utils/sanitizeHtml';

const schema: Schema = getSchema([
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    codeBlock: false,
    history: false,
  }),
  ...sharedProseExtensions,
]);

/** Parse hostile HTML the way any prose surface does, and render it back. */
function throughProse(html: string): string {
  const input = document.createElement('div');
  input.innerHTML = html;
  const doc = PMDOMParser.fromSchema(schema).parse(input);
  const out = document.createElement('div');
  out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
  return out.innerHTML;
}

/**
 * Assert nothing executable survived.
 *
 * Checks the serialized string for script/frame elements and event handlers, and
 * re-parses into an inert document to check for `javascript:`-style URLs — a
 * string search alone would miss `java&#115;cript:` and similar, which the DOM
 * decodes for us.
 */
function expectInert(rendered: string, label: string): void {
  const inert = new DOMParser().parseFromString(`<body>${rendered}</body>`, 'text/html');

  for (const tag of [
    'script',
    'iframe',
    'object',
    'embed',
    'form',
    'style',
    'link',
    'meta',
    // `<base>` rewrites every relative URL on the page — no payload of its own,
    // which is exactly why it is easy to leave off a list like this.
    'base',
    'frame',
    'frameset',
  ]) {
    expect(inert.body.querySelector(tag), `${label}: a <${tag}> survived`).toBeNull();
  }

  for (const el of inert.body.querySelectorAll('*')) {
    for (const attr of el.attributes) {
      expect(
        attr.name.toLowerCase().startsWith('on'),
        `${label}: event handler '${attr.name}' survived on <${el.tagName.toLowerCase()}>`,
      ).toBe(false);

      if (['href', 'src', 'xlink:href', 'action', 'formaction'].includes(attr.name.toLowerCase())) {
        const scheme = attr.value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
        expect(
          /^(javascript|vbscript|data:text\/html)/.test(scheme),
          `${label}: '${attr.name}' carries an executable URL (${attr.value})`,
        ).toBe(false);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. The schema drops what it does not model
// ---------------------------------------------------------------------------

const HOSTILE_DOCUMENTS: { name: string; html: string }[] = [
  { name: 'script tag', html: '<p>before</p><script>alert(1)</script><p>after</p>' },
  { name: 'inline event handler', html: '<p onclick="alert(1)">click me</p>' },
  { name: 'img onerror', html: '<p><img src="x" onerror="alert(1)"></p>' },
  { name: 'svg onload', html: '<svg onload="alert(1)"><circle r="10"></circle></svg>' },
  { name: 'iframe', html: '<iframe src="https://evil.test"></iframe>' },
  { name: 'object + embed', html: '<object data="evil.swf"></object><embed src="evil.swf">' },
  { name: 'form with formaction', html: '<form action="https://evil.test"><button formaction="https://evil.test">go</button></form>' },
  { name: 'javascript: link', html: '<p><a href="javascript:alert(1)">click</a></p>' },
  { name: 'javascript: with mixed case and whitespace', html: '<p><a href="  JaVaScRiPt:alert(1)">click</a></p>' },
  { name: 'javascript: with an embedded newline', html: '<p><a href="java\nscript:alert(1)">click</a></p>' },
  { name: 'javascript: html-entity encoded', html: '<p><a href="java&#115;cript:alert(1)">click</a></p>' },
  { name: 'vbscript: link', html: '<p><a href="vbscript:msgbox(1)">click</a></p>' },
  { name: 'data:text/html link', html: '<p><a href="data:text/html,<script>alert(1)</script>">click</a></p>' },
  { name: 'style tag', html: '<style>body{background:url(javascript:alert(1))}</style><p>x</p>' },
  { name: 'style attribute with an expression', html: '<p style="background:url(javascript:alert(1))">x</p>' },
  { name: 'meta refresh', html: '<meta http-equiv="refresh" content="0;url=javascript:alert(1)"><p>x</p>' },
  { name: 'base tag', html: '<base href="https://evil.test/"><p>x</p>' },
  { name: 'nested breakout attempt', html: '<p>a</p><div><script>alert(1)</script></div><p>b</p>' },
];

describe('hostile HTML through the prose schema', () => {
  for (const { name, html } of HOSTILE_DOCUMENTS) {
    it(`${name} is inert after a prose round-trip`, () => {
      expectInert(throughProse(html), name);
    });
  }

  it('keeps the surrounding prose while dropping the payload', () => {
    // Sanitizing must not be destructive: a reader should still get the
    // document. This is the same "siblings survive" invariant the relay's
    // round-trip harness pins.
    const out = throughProse('<p>before</p><script>alert(1)</script><p>after</p>');
    expect(out).toContain('before');
    expect(out).toContain('after');
  });
});

// ---------------------------------------------------------------------------
// 2. A user-supplied filename cannot break out of the chip (JP-495)
// ---------------------------------------------------------------------------

const HOSTILE_FILENAMES = [
  '"><script>alert(1)</script>.pdf',
  '"><img src=x onerror=alert(1)>.pdf',
  "' onmouseover='alert(1)'.pdf",
  '</span><script>alert(1)</script>.pdf',
  '<script>alert(1)</script>.pdf',
];

const HASH = 'a'.repeat(64);

describe('a hostile filename in a file chip', () => {
  for (const fileName of HOSTILE_FILENAMES) {
    it(`is inert: ${fileName.slice(0, 32)}`, () => {
      // Built the way the editor builds it — through the DOM, which is what
      // makes the escaping real rather than a string concat we got lucky with.
      const span = document.createElement('span');
      span.setAttribute('data-file-ref', '');
      span.setAttribute('data-blob-ref', `blob://${HASH}`);
      span.setAttribute('data-file-name', fileName);
      span.textContent = fileName;
      const wrapper = document.createElement('p');
      wrapper.appendChild(span);

      const rendered = throughProse(wrapper.outerHTML);
      expectInert(rendered, fileName);

      // And the name still round-trips intact — an escaping bug that mangles
      // the filename is a different bug, not a fix.
      const parsed = new DOMParser().parseFromString(`<body>${rendered}</body>`, 'text/html');
      expect(parsed.body.querySelector('[data-file-ref]')?.getAttribute('data-file-name')).toBe(
        fileName,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// 3. The bibliography's stored-HTML cache, and a whiteboard note
// ---------------------------------------------------------------------------

describe('sanitizeBibliographyHtml', () => {
  it('keeps the CSL vocabulary intact', () => {
    const csl =
      '<div class="csl-bib-body"><div data-csl-entry-id="knuth" class="csl-entry">' +
      'Knuth, D. (1997). <i>The Art of Computer Programming</i>. ' +
      '<a href="https://example.com/doi">link</a></div></div>';
    const out = sanitizeBibliographyHtml(csl);
    expect(out).toContain('csl-entry');
    expect(out).toContain('data-csl-entry-id="knuth"');
    expect(out).toContain('<i>The Art of Computer Programming</i>');
    expect(out).toContain('href="https://example.com/doi"');
  });

  const HOSTILE_BIB = [
    { name: 'script tag', html: '<div class="csl-entry">Ref<script>alert(1)</script></div>' },
    { name: 'img onerror', html: '<div class="csl-entry"><img src=x onerror="alert(1)">Ref</div>' },
    { name: 'handler on an allowed element', html: '<div class="csl-entry" onclick="alert(1)">Ref</div>' },
    { name: 'javascript: href', html: '<div class="csl-entry"><a href="javascript:alert(1)">Ref</a></div>' },
    { name: 'iframe', html: '<div class="csl-entry"><iframe src="https://evil.test"></iframe>Ref</div>' },
    { name: 'style attribute', html: '<div class="csl-entry" style="background:url(javascript:alert(1))">Ref</div>' },
    { name: 'svg onload', html: '<div class="csl-entry"><svg onload="alert(1)"></svg>Ref</div>' },
    { name: 'form', html: '<div class="csl-entry"><form action="https://evil.test"><input name="x"></form>Ref</div>' },
  ];

  for (const { name, html } of HOSTILE_BIB) {
    it(`neutralizes ${name}`, () => {
      const out = sanitizeBibliographyHtml(html);
      expectInert(out, name);
      // The citation text itself survives — sanitizing is not deleting.
      expect(out).toContain('Ref');
    });
  }

  it('drops script content rather than unwrapping it into visible text', () => {
    // Unwrapping is right for a disallowed *wrapper* (the citation inside must
    // survive) and wrong for <script>, whose "text" is code — unwrapping would
    // paint `alert(1)` into the bibliography as if it were a reference.
    const out = sanitizeBibliographyHtml('<div class="csl-entry">Ref<script>alert(1)</script></div>');
    expect(out).not.toContain('alert(1)');
  });

  it('unwraps a disallowed wrapper but keeps the citation inside it', () => {
    const out = sanitizeBibliographyHtml('<article><div class="csl-entry">Knuth, D.</div></article>');
    expect(out).toContain('Knuth, D.');
    expect(out).not.toContain('<article');
  });

  it('survives a nesting depth that would blow a naive recursive walk', () => {
    // Not a XSS in itself — a hang is still a denial of service, and the input
    // is document-controlled.
    const deep = '<div>'.repeat(500) + 'Ref' + '</div>'.repeat(500);
    expect(sanitizeBibliographyHtml(deep)).toContain('Ref');
  });
});

describe('sanitizeNoteHtml', () => {
  for (const { name, html } of HOSTILE_DOCUMENTS) {
    it(`${name} is inert in a note`, () => {
      expectInert(sanitizeNoteHtml(html), name);
    });
  }

  it('keeps what typing, the buttons and a paste make', () => {
    for (const html of [
      '<ol type="a"><li value="4">four</li></ol>',
      '<a href="tel:+15550100">a number</a>',
      '<img src="data:image/svg+xml,%3Csvg/%3E">',
      '<b>bold</b> <i>italic</i> <u>underlined</u> <s>struck</s><br>',
      '<div>one</div><div><br></div><div>two</div>',
      '<ul><li>one</li><li>two</li></ul>',
      '<ol start="3"><li>three</li></ol>',
      '<font color="#ff0000">red</font>',
      '<span style="color: rgb(1, 2, 3); background-color: yellow; font-size: 12px; text-align: center">styled</span>',
      '<a href="https://example.com">a link</a>',
      '<img src="data:image/png;base64,AAAA" alt="a picture" width="40">',
      '<table><tbody><tr><td colspan="2">cell</td></tr></tbody></table>',
      '&lt;b&gt; is how bold starts, 1 &lt; 2 &amp; so on',
    ]) {
      expect(sanitizeNoteHtml(html)).toBe(html);
    }
  });

  it('drops what would place it elsewhere on the page or take on the app’s styles', () => {
    const out = sanitizeNoteHtml('<div class="modal-overlay" id="root" style="position: fixed; inset: 0; color: red">all over</div>');
    expect(out).toBe('<div style="color: red">all over</div>');
  });

  it('keeps the lines of a page apart, whose elements don’t stay', () => {
    const out = sanitizeNoteHtml('<header>Tides</header><section>High<br>4.1 m</section><figure><img><figcaption>Low</figcaption></figure>');
    expect(out).toBe('<div>Tides</div><div>High<br>4.1 m</div><div><img><div>Low</div></div>');
  });

  it('keeps the highlight of a spreadsheet or a letter, and nothing else of a background', () => {
    const styled = (style: string) => sanitizeNoteHtml(`<span style="${style}">x</span>`);
    expect(styled('background:yellow')).toBe('<span style="background-color: yellow">x</span>');
    expect(styled('background: rgb(1, 2, 3)')).toBe('<span style="background-color: rgb(1, 2, 3)">x</span>');
    expect(styled('background: url(https://evil.test/beacon.png)')).toBe('<span>x</span>');
    expect(styled('background: yellow url(https://evil.test/beacon.png)')).toBe('<span>x</span>');
  });

  it('keeps nothing in a style that could fetch, however it’s written', () => {
    for (const value of ['url(https://evil.test/a)', 'URL (x)', '\\75rl(https://evil.test/a)', 'expression(alert(1))']) {
      expect(sanitizeNoteHtml(`<span style="color: ${value}">x</span>`)).toBe('<span>x</span>');
    }
  });

  it('keeps no name, which would stand in for a property of the page, and no comment', () => {
    expect(sanitizeNoteHtml('one<!-- a comment --><img name="body"><a name="cookie">two</a>')).toBe('one<img><a>two</a>');
  });

  it('shows no picture whose data isn’t one', () => {
    expect(sanitizeNoteHtml('<img src="data:text/html,<script>alert(1)</script>">')).toBe('<img>');
  });

  it('drops the code of an svg’s script and style, and keeps the text around it', () => {
    const out = sanitizeNoteHtml('one<svg><script>alert(1)</script><style>p{}</style><text>two</text></svg>three');
    expect(out).toBe('onetwothree');
  });

  it('is inert after the browser has read it twice', () => {
    // Cleaned, written out, and read again by the note's element: markup that
    // means one thing in the first reading and another in the second.
    for (const html of [
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
      '<xmp><p title="</xmp><img src=x onerror=alert(1)>"></xmp>',
      '<textarea><p title="</textarea><img src=x onerror=alert(1)>"></textarea>',
      '<svg></p><style><a id="</style><img src=x onerror=alert(1)>">',
      '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=alert(1)&gt;">',
      '<form><math><mtext></form><form><mglyph><style></math><img src=x onerror=alert(1)>',
      '<template><img src=x onerror=alert(1)></template>',
      '<table><td><svg><foreignObject><p onclick=alert(1)>x</table>',
    ]) {
      expectInert(sanitizeNoteHtml(html), html);
      expectInert(sanitizeNoteHtml(sanitizeNoteHtml(html)), html);
    }
  });

  it('gives the same again', () => {
    // It's shown, typed on, stored and shown again.
    for (const { html } of HOSTILE_DOCUMENTS) {
      const once = sanitizeNoteHtml(html);
      expect(sanitizeNoteHtml(once)).toBe(once);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. The battery must be able to fail
// ---------------------------------------------------------------------------

describe('the assertions themselves', () => {
  // Everything above passes because the schema and the sanitizer do their job.
  // That is indistinguishable from passing because the assertions check nothing
  // — which is how three guards written during JP-495 and one during JP-496 got
  // through. These are the mutation tests, kept in the file rather than run once
  // by hand.
  it('expectInert rejects a surviving script tag', () => {
    expect(() => expectInert('<p>x</p><script>alert(1)</script>', 'self-test')).toThrow();
  });

  it('expectInert rejects a surviving event handler', () => {
    expect(() => expectInert('<p onclick="alert(1)">x</p>', 'self-test')).toThrow();
  });

  it('expectInert rejects a javascript: href, however it is spelled', () => {
    expect(() => expectInert('<a href="javascript:alert(1)">x</a>', 'self-test')).toThrow();
    expect(() => expectInert('<a href="  JaVaScRiPt:alert(1)">x</a>', 'self-test')).toThrow();
    expect(() => expectInert('<a href="java script:alert(1)">x</a>', 'self-test')).toThrow();
  });

  it('expectInert passes clean markup', () => {
    expect(() => expectInert('<p>hello <a href="https://ok.test">link</a></p>', 'self-test')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 5. Every sink actually uses a sanitizer
// ---------------------------------------------------------------------------

describe('every place that writes HTML', () => {
  // The sanitizer tests above call it directly, so they would stay green if a
  // component stopped calling it, or a new one never did. This checks the
  // wiring instead of the function, in the whole of `src`.
  const src = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const files = (readdirSync(src, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\.|^test\//.test(file))
    .map((file) => ({ file: file.split(sep).join('/'), source: readFileSync(resolve(src, file), 'utf8') }));

  /** What may be written: a call of this, or this. KaTeX's output is its own markup, with its input escaped. */
  const WRITERS: Record<string, string> = {
    'tiptap/CitationExtension.ts': 'sanitizeBibliographyHtml',
    'tiptap/citationHoverCard.ts': 'sanitizeBibliographyHtml',
    'ui/StickyNote.tsx': 'sanitizeNoteHtml',
    'tiptap/LatexExtension.ts': 'renderLatex',
    'utils/equationPicture.ts': 'html', // boxOf(), with what katex.renderToString returned
  };

  /** Whether `code` is `writer`, or one call of it, with nothing before or after. */
  function isOnly(writer: string, code: string): boolean {
    if (code === writer) return true;
    if (!code.startsWith(`${writer}(`)) return false;
    let depth = 0;
    const end = [...code].findIndex((char) => (depth += Number(char === '(') - Number(char === ')')) === 0 && char === ')');
    return end === code.length - 1;
  }

  it('writes what a sanitizer or KaTeX made', () => {
    // Checked on each assignment, not the file, so an unused import cannot
    // satisfy it.
    const writes = files.flatMap(({ file, source }) =>
      [...source.matchAll(/\.(?:innerHTML|outerHTML|srcdoc)\s*(?:\+|\|\||&&|\?\?)?=(?!=)\s*([^;\n]*)/g)].map(([, value]) => ({ file, value: value!.trim() })),
    );
    expect(new Set(writes.map(({ file }) => file))).toEqual(new Set(Object.keys(WRITERS)));
    for (const { file, value } of writes) {
      expect(
        isOnly(WRITERS[file]!, value),
        `${file} writes unsanitized HTML: ${value.slice(0, 90)}. What a document holds, a collaborator, ` +
          `an MCP agent, or an import can write — raw markup here is stored XSS for every viewer.`,
      ).toBe(true);
    }
  });

  /** HTML by any other way than an assignment to one of those properties. */
  const OTHER_WAYS =
    /dangerouslySetInnerHTML|insertAdjacentHTML|createContextualFragment|HTMLUnsafe|srcDoc|insertHTML|['"](?:innerHTML|outerHTML|srcdoc)['"]|(?<!\.)\b(?:innerHTML|outerHTML|srcdoc)\s*[:,}]|(?<!\bstate|\bclipboard)\.write(?:ln)?\(/;

  /** Without its comments, which may name a way that isn't taken. */
  const code = (source: string) => source.replace(/^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  it('no component writes HTML another way', () => {
    const others = files.flatMap(({ file, source }) => {
      const way = OTHER_WAYS.exec(code(source));
      return way ? [`${file}: ${way[0]}`] : [];
    });
    expect(others).toEqual([]);
  });

  it('what is parsed elsewhere is only read', () => {
    // Elements parsed from markup can be put on the page as they are, without
    // any HTML being written. These read them, or write them out as text for
    // another reader. One that's new here: make sure that it does no more.
    const parsing = files.filter(({ source }) => /\bDOMParser\b/.test(code(source))).map(({ file }) => file);
    expect(parsing.sort()).toEqual([
      'collaboration/proseSchema.ts',
      'migrations/documentMigrations.ts',
      'services/queuedSaves.ts',
      'shapes/import/adapters/drawioAdapter.ts',
      'tiptap/clipboard/normalizePastedHtml.ts',
      'tiptap/clipboard/proseCopy.ts',
      'tiptap/clipboard/proseMarkdown.ts',
      'ui/InsertLinkDialog.tsx',
      'ui/pages/pageLabel.ts',
      'utils/pdfExport/blocks.ts',
      'utils/sanitizeHtml.ts',
      'utils/svgUtils.ts',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. The sanitizer must keep the formatting citeproc actually emits
// ---------------------------------------------------------------------------

describe('bibliography formatting survives sanitizing', () => {
  // `style` was originally dropped outright — the safe-looking choice, and the
  // wrong one. citeproc's HTML formatter emits it for real formatting
  // (`citeproc_commonjs.js`: `@font-variant/small-caps`,
  // `@text-decoration/underline`, and a `white-space:nowrap` wrapper around
  // thin spaces). Dropping it silently degrades every CSL style that uses them.
  // APA — the default, and the easiest thing to test with — uses none, so this
  // would not have surfaced without going looking.
  const KEEP: [string, string][] = [
    ['small-caps author names', 'font-variant:small-caps'],
    ['de-emphasis inside an italic run', 'font-style:normal'],
    ['non-bold inside a bold run', 'font-weight:normal'],
    ['underlined titles', 'text-decoration:underline'],
    ['unwrappable thin-spaced page ranges', 'white-space:nowrap'],
  ];

  for (const [why, decl] of KEEP) {
    it(`keeps ${decl} — ${why}`, () => {
      const out = sanitizeBibliographyHtml(`<span style="${decl}">Knuth</span>`);
      const [prop, value] = decl.split(':') as [string, string];
      expect(out).toContain(prop);
      expect(out).toContain(value);
      expect(out).toContain('Knuth');
    });
  }

  const DROP: [string, string][] = [
    ['overlay positioning', 'position:fixed;top:0;left:0;width:100vw;height:100vh'],
    ['a resource fetch', 'background:url(https://evil.test/beacon.png)'],
    ['a script URL', 'background:url(javascript:alert(1))'],
    ['a legacy script vector', 'width:expression(alert(1))'],
    ['paint properties with no bibliography use', 'display:none'],
  ];

  for (const [why, decl] of DROP) {
    it(`drops ${decl.slice(0, 34)} — ${why}`, () => {
      const out = sanitizeBibliographyHtml(`<span style="${decl}">Knuth</span>`);
      expect(out).not.toMatch(/style=/);
      // Dropping the declaration must not drop the citation with it.
      expect(out).toContain('Knuth');
    });
  }

  it('keeps the allowed half of a mixed declaration and drops the rest', () => {
    const out = sanitizeBibliographyHtml(
      '<span style="font-variant:small-caps; position:fixed; background:url(x)">Knuth</span>',
    );
    expect(out).toContain('font-variant');
    expect(out).not.toContain('position');
    expect(out).not.toContain('url(');
  });
});
