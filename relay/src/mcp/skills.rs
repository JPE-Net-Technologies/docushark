//! Agent guidance for the MCP surface (JP-328, Pillar 3).
//!
//! Powers the `docushark_get_skills` tool. Agents that don't already know the
//! DocuShark recipes tend to fire malformed tool calls — most damagingly
//! malformed prose, the exact class the write gate (JP-328) has to heal. This
//! module gives them the rules up front: a hand-authored **content contract**
//! (what valid prose / shape input looks like) plus the repeatable **recipes**.
//!
//! **Traversal-safe by construction.** The recipe bodies are embedded at compile
//! time via `include_str!` into a fixed, closed table (`SKILLS`). A `skill`
//! argument is only ever *matched against* that table — it is never used to build
//! a filesystem path, so there is no path-traversal surface at all (no `..`, no
//! symlink, no disk read on the request path). The vendored copies under
//! `skills/` are kept honest against the canonical top-level `skills/` by
//! `vendored_skills_match_source` in the test module.

use serde_json::{json, Value};

/// The valid-content contract, surfaced so an agent authors schema-valid prose
/// and shapes the first time instead of relying on the relay to heal it. Kept in
/// lockstep with `sync::prose_validate` (the write gate) and the client prose
/// schema (`proseSchemaContract.test.ts`).
pub const CONTENT_CONTRACT: &str = r#"# DocuShark content contract (read before writing)

## Prose (set_prose / add_prose_page / insert_section)
- Pass Markdown by default, or well-formed HTML with format:"html".
- A document may be open in someone's editor while you write. Change one block at
  a time (set_prose with an id or anchor, insert_block, delete_block, move_block).
  When you rewrite a whole page, or use insert_section / restructure_outline /
  edit_table, pass the `revision` from your last read as `expectedRevision`: if
  the page changed since, the write is refused with ERR_STALE_WRITE and nothing
  is written, so re-read and apply your change to the current content. Name
  headings by their `id` from get_outline, not their index.
- Allowed block types only: paragraph, heading (h1-h6), bulletList/orderedList
  (with listItem), blockquote, codeBlock, table, horizontalRule, image, figure
  (with figcaption), callout, gallery, math block, task list (with checkable
  taskItem children). Anything else is unwrapped to its text and reported in
  fixes.
- Atoms carry NO children: image, horizontalRule, hardBreak, an inline citation,
  a field reference, an inline/block math node. Never nest content inside them.
- A list item must start with a line of text (a paragraph); an image, code block,
  table, quote or nested list may follow that line in the item. When you write
  whole content (set_prose without anchor or id, add_prose_page, the body of
  insert_section), an item that begins with another block gets an empty first
  line, reported in fixes as `added_line`. An anchored write (set_prose with
  anchor or id, insert_block) that would leave an item starting with another
  block is refused (ERR_INSERT_ITEM_HEAD), naming the item. Keep headings out of
  list items: get_outline and the section tools treat every heading as a section.
- LaTeX math: write `$$ … $$` on its own line for a block (display) equation, or
  `$ … $` for inline math — e.g. `$$\frac{a}{b}$$` or "cost is $O(n \log n)$".
  In a list outside a block quote, put the `$$ … $$` line under a line of the
  item's text, indented like that text, and the equation stays in the item.
  Backslash commands and subscripts survive verbatim (`\frac`, `\,`, `\%`,
  `x_{i}`). To keep prose dollars literal, an inline `$` only opens before a
  non-space, non-digit and closes after a non-space — so "$5 and $10" stays
  literal; `$` inside code stays literal. (Equivalent HTML with format:"html":
  `<div data-math-block data-latex="…"></div>` /
  `<span data-math-inline data-latex="…"></span>`.)
- Citations: to cite a source inline, first add it to the document's reference
  library with `add_reference` (by DOI or CSL-JSON), then reference it in prose as
  `<span data-citation data-ref-id="<id>" data-label="(Author, Year)">(Author, Year)</span>`
  (format:"html"), where `<id>` is a library id you added. **For any researched or
  scholarly content, cite real sources this way — don't hand-type a "References"
  list.** For the reference list, place an empty `<div data-bibliography></div>`
  where it belongs (Markdown or format:"html"): the editor renders the formatted
  list from the library and caches it in the node, so you never type the entries.
- `data-label` is a CACHE, not the source of truth. A connected editor recomputes
  it from the library entry in the active citation style and writes the result
  back over whatever you wrote. So a citation that renders as the title instead
  of "(Author, Year)" means the LIBRARY ENTRY is missing an author — repair it
  with `update_reference` (fields merge; an explicit null clears one). Rewriting
  the label alone will be overwritten the next time an editor opens the page.
  `delete_reference` removes an entry, and refuses while it is still cited unless
  you pass `force`.
- Fields: define a reusable value with `set_fields`, then reference it as `{{name}}`
  (Markdown). The value is resolved at write time, so the field reads correctly in
  an export, in `get_prose`, and on a non-collaborative open — you do not need to
  hand-write the span. A name with no matching field stays an unresolved
  placeholder for a live editor to fill. `{{name}}` also works inside a link or
  image destination, where the value replaces the token in the URL itself.
- Character entities: with format:"markdown" (the default) and format:"html",
  named entities (`&mdash;`, `&le;`, `&aacute;`) and numeric ones (`&#275;`,
  `&#x2014;`) both decode to the character. Literal Unicode is always safe too.
  A literal ampersand in HTML must still be written `&amp;` — including inside a
  URL, where `?a=1&sect;b` is read as a section sign exactly as a browser would
  read it. After any format:"html" write, reading the page back is a cheap way to
  confirm you got what you meant.
- Every <img> needs a real src (a blob:, https:, or data: URL). A src-less image
  is dropped — it would crash the editor.
- Tables must be rectangular *counting spans*: a <table> of <tr> rows whose
  cells cover a full grid — merged cells (colspan/rowspan) and column widths
  (colwidth="120,80") round-trip. Genuinely short rows are padded; a colspan=1/
  rowspan=1 is the default and is normalized away. For STRUCTURAL table work —
  add/delete/move rows or columns, merge/split cells, header toggles, column
  widths — use get_table (the coordinate model) + edit_table, never a
  whole-page rewrite; to change a cell's TEXT, use set_prose with the cell's
  block id from get_table.
- A page is never truly empty; an empty write leaves one empty paragraph.
- Block formatting round-trips, so you can read it back and set it: a cell's
  colour/alignment (<td style="background-color: …; text-align: …">), a header's
  scope, paragraph/heading alignment (style="text-align: …"), an ordered list's
  start + type. Set these by writing the styled HTML with format:"html".
- Inline formatting round-trips too (set via format:"html"): highlight colour
  (<mark style="background-color: …">) and text colour (<span style="color: …">),
  alongside the marks bold/italic/underline/strike/code/sub/sup and links. A code
  block keeps its language: <pre><code class="language-rust">…</code></pre>.
  The editor's other forms work too: <b>, <i>, <del>, <strike>, and a style on
  any element (font-weight, font-style, text-decoration, vertical-align), so a
  Google Docs paste keeps its formatting.
- Task lists are checkable: <ul data-type="taskList"><li data-type="taskItem"
  data-checked="true"><p>…</p></li></ul> (write with format:"html"). Markdown
  `- [x] done` and a list whose every item starts with <input type="checkbox">
  become task lists too.
- To change ONE line without rewriting the page, use set_prose with anchor = that
  line's current text — it reaches a single bullet, table cell, heading, or
  paragraph anywhere on the page, leaving its list/table/quote and siblings intact.
- To ADD a block without rewriting the page, use insert_block with anchor = a line
  you can see + the new content: it's placed as a structural sibling (a new bullet
  beside a bullet, a top-level block beside one), side "before"/"after". A list in
  the content joins the anchored list at the anchored bullet's level, and any line
  of a list item anchors the whole item. A list item must start with a line of
  text: beside a bullet, a block after a line (an image, code block, table or
  quote) joins that line's new bullet, and content that begins with one is
  refused (ERR_INSERT_ITEM_HEAD); anchor a block outside the list, or use
  insert_section for a heading. Rule of thumb: set_prose+anchor CHANGES a line,
  insert_block ADDS one.
- To REMOVE a block, use delete_block with anchor = the line: it removes the block
  (a paragraph, a heading, a bullet), not just the text — deleting the last bullet
  removes the empty list; the page never goes fully empty. Inside a list item that
  holds more than one line or nested items, only the anchored line goes; pass
  wholeItem: true to remove the item with everything in it. Deleting an item's
  first line is refused (ERR_DELETE_ITEM_HEAD) when the block after it isn't a
  line of text, since an item must start with one: pass wholeItem: true, or
  delete or move those blocks first.
- To REORDER a block, use move_block with anchor = the block + targetAnchor = a
  block to move it next to (side "before"/"after"): reposition bullets (within or
  across lists) or top-level blocks — the whole unit moves, sub-items included.
  Same-kind only for now (bullet↔bullet or top-level↔top-level).

## Shapes (generate_diagram / add_shape / connect)
- Prefer generate_diagram for anything with edges: pass nodes [{id,label,kind?}]
  and edges [{from,to,label?}] and let the relay lay it out. Don't hand-place
  coordinates — it fights the router.
- Shape ids must be unique; every edge endpoint must name an existing node id.
- Styling is inline per shape ({fill,stroke,strokeWidth,labelColor} or "AUTO").
- Use the exact field names — an unrecognized key (e.g. fillColor for style.fill)
  is dropped, and an out-of-range value (heading level, labelPosition) is clamped.
- Reading a big diagram: call get_page with summary:true first (counts by kind
  and the bounding box), then read only what you need with ids, kinds, text,
  region and fields. A full read of a 100-shape page costs about 25k tokens.
- Files attach via add_file (never add_shape): it uploads the bytes (base64 /
  url / an existing blobRef) and places a file card on a canvas page. Read
  attachments with list_files + get_file; check headroom with get_storage.

If a write reports a `fixes` array, the relay adjusted your input: it healed
malformed prose, **dropped** an unrecognized/invalid field (`dropped_unknown` /
`dropped_invalid`), or **clamped** a value (`clamped`). Prose HTML the editor
has no equivalent for is reported too: `unwrapped_element` (replaced by its
text), `removed_element` (kept nothing) and `stripped_atom_text` (text inside a
field, citation, file or math atom, which keeps its value in an attribute),
each with the element in `nodeType` and a `count`. `added_line` means a list
item began with another block (its type in `nodeType`, the item in `path`), so
it got an empty first line. Each entry has an `action` +
`reason` (shape fixes also name the `field`). Read it, correct the source, and
re-send so nothing is silently lost."#;

/// `(slug, when-to-use, full SKILL.md body)`. Bodies embedded at compile time —
/// a fixed set, so `skill_body` can only ever return one of these (no fs lookup).
const SKILLS: &[(&str, &str, &str)] = &[
    (
        "architecture-rfc",
        "Author an architecture/design RFC with a system diagram.",
        include_str!("skills/architecture-rfc.SKILL.md"),
    ),
    (
        "document-codebase-module",
        "Document a code module: prose walkthrough plus a component diagram.",
        include_str!("skills/document-codebase-module.SKILL.md"),
    ),
    (
        "diagram-from-description",
        "Turn a described system/sequence into a clean, auto-laid-out diagram.",
        include_str!("skills/diagram-from-description.SKILL.md"),
    ),
    (
        "meeting-notes-to-doc",
        "Turn raw notes into a structured, outlined document.",
        include_str!("skills/meeting-notes-to-doc.SKILL.md"),
    ),
    (
        "attach-files",
        "Attach, read, or manage document files (upload, download, storage headroom).",
        include_str!("skills/attach-files.SKILL.md"),
    ),
    (
        "edit-tables",
        "Restructure a prose table: add/delete/move rows or columns, merge/split cells, headers, widths.",
        include_str!("skills/edit-tables.SKILL.md"),
    ),
    (
        "research-writeup",
        "Write a researched/scholarly document that cites real sources (inline citations, references, tables, math).",
        include_str!("skills/research-writeup.SKILL.md"),
    ),
];

/// The catalogue (slug + when-to-use for every recipe) plus the content
/// contract — what `get_skills` returns with no `skill` argument.
pub fn catalogue_json() -> Value {
    let skills: Vec<Value> = SKILLS
        .iter()
        .map(|(slug, when, _)| json!({ "skill": slug, "whenToUse": when }))
        .collect();
    json!({
        "skills": skills,
        "contentContract": CONTENT_CONTRACT,
        "hint": "Call get_skills with { skill: \"<slug>\" } for a recipe's full steps.",
    })
}

/// The full SKILL.md body for `slug`, or `None` if it isn't one of the fixed
/// recipes. A plain table match — `slug` never touches the filesystem.
pub fn skill_body(slug: &str) -> Option<&'static str> {
    SKILLS
        .iter()
        .find(|(s, _, _)| *s == slug)
        .map(|(_, _, body)| *body)
}

/// Comma-separated valid slugs, for an educational error on an unknown name.
pub fn valid_slugs() -> String {
    SKILLS
        .iter()
        .map(|(s, _, _)| *s)
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_lists_every_recipe_and_the_contract() {
        let cat = catalogue_json();
        let skills = cat["skills"].as_array().unwrap();
        assert_eq!(skills.len(), SKILLS.len());
        assert!(cat["contentContract"].as_str().unwrap().contains("content contract"));
    }

    #[test]
    fn known_slug_returns_its_body() {
        let body = skill_body("diagram-from-description").unwrap();
        assert!(body.contains("generate_diagram"), "expected the recipe body");
    }

    #[test]
    fn unknown_and_traversal_slugs_return_none() {
        // The whole point: a `skill` argument can never escape the fixed table.
        assert!(skill_body("nope").is_none());
        assert!(skill_body("../../../../etc/passwd").is_none());
        assert!(skill_body("..%2f..%2fetc%2fpasswd").is_none());
        assert!(skill_body("architecture-rfc/../meeting-notes-to-doc").is_none());
        assert!(skill_body("").is_none());
    }

    #[test]
    fn vendored_skills_match_source() {
        // Keep the vendored copies honest: each must byte-match the canonical
        // top-level skills/. Skips when the source tree isn't present (e.g. the
        // relay-only Docker build context), so it never breaks a hermetic build —
        // it only catches drift in dev / CI, where the full repo is checked out.
        use std::path::Path;
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills");
        if !root.exists() {
            return;
        }
        for (slug, _, vendored) in SKILLS {
            let src = root.join(slug).join("SKILL.md");
            let source = std::fs::read_to_string(&src)
                .unwrap_or_else(|e| panic!("reading canonical {src:?}: {e}"));
            assert_eq!(
                source, *vendored,
                "vendored relay/src/mcp/skills/{slug}.SKILL.md has drifted from \
                 skills/{slug}/SKILL.md — re-copy it",
            );
        }
    }
}
