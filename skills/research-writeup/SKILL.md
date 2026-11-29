---
name: docushark-research-writeup
description: Use when the user wants a researched or scholarly document in DocuShark — a lab/study write-up, literature note, or any prose that should cite real sources. Produces structured prose with inline citations, tables, math, and an optional diagram. Requires the DocuShark MCP server to be connected.
---

# Author a cited research write-up in DocuShark

Produce a scholarly document that **cites real sources** — inline citations backed
by the document's reference library — rather than a hand-typed list. Work in one
**relay** document (MCP can't write local documents).

## Steps

1. **Create the document.** Call `create_document` with a clear `name`. Keep the
   returned `id` — it's `docId` for every later call.

2. **Find the pages.** `create_document` returned `prosePageId` (write here) and
   `canvasPageId` (a canvas page, if you want a figure).

3. **Add your sources to the library FIRST.** Call `add_reference(docId, …)` for
   each source — by `doi` (resolved for you via doi.org) or a CSL-JSON `items`
   object with a stable `id` (e.g. `"smith2020"`). Keep each id; you cite by it.

4. **Write the body with inline citations.** Call `set_prose(docId, prosePageId,
   content)`. Where you make a claim from a source, cite it inline (format:"html"):

   ```html
   Faster tempo loads attention during encoding
   <span data-citation data-ref-id="smith2020" data-label="(Smith, 2020)">(Smith, 2020)</span>.
   ```

   The `data-ref-id` must match an id you added in step 3. A typical structure:

   ```markdown
   # {{Title}}

   > **Field:** {{Field}} · **Author:** {{Author}}

   ## Background      (claims -> inline citations)
   ## Method
   ## Results         (a table; stats inline as $F(2,57)=8.1,\ p<.01$)
   ## Discussion
   ## References      (place the bibliography node here — see step 6)
   ```

   Set field values with `set_fields`, then reference them as `{{Author}}`. The
   value is resolved at write time, so a field is not blank in an export even if
   the document is never opened in an editor.

5. **(Optional) Add a figure.** Use `generate_diagram(docId, canvasPageId, nodes,
   edges)` for a study-design or concept diagram, and refer to it from the prose.

6. **Place the bibliography; never type it.** Under the References heading, write
   `<div data-bibliography></div>` — it works in Markdown or `format:"html"`. That
   empty node is all you place: the editor renders the formatted list from the
   library in the active citation style and caches it in the node. Until an editor
   has opened the document once, an export or `get_prose` shows the node without a
   list yet.

7. **Confirm.** Call `get_document(docId)` — check the prose page and any canvas
   `shapeCount`. Give the user the document `id`/name.

## Tips

- **Cite by default.** Any factual claim drawn from a source gets an inline
  citation — never a manual "References" paragraph. The library + inline citations
  are the real, editor-native way, and they power the generated bibliography.
- **DOIs are easiest.** `resolve_doi` previews a reference; `add_reference` with a
  `doi` fills clean metadata automatically.
- **Math and tables** live in the same prose: `$…$` / `$$…$$` for equations, and
  Markdown tables for results.
