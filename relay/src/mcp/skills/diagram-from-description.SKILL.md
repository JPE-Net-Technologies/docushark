---
name: docushark-diagram-from-description
description: Use when the user describes a system, flow, or sequence in words and wants it turned into a clean diagram in DocuShark (architecture, flowchart, dependency graph, or sequence-style flow). Requires the DocuShark MCP server to be connected.
---

# Generate a diagram from a description in DocuShark

Convert a plain-language description into an auto-laid-out diagram. The relay does
all positioning and routing — your job is to model the description as a graph of
**nodes** and **edges**. Work in one **relay** document.

## Steps

1. **Model the description as a graph.** Extract:
   - **Nodes** — the things (services, steps, states, participants). Give each a
     short stable `id` and a human `label`.
     Mark anything external/an actor as `kind: "ellipse"`; everything else is a
     `"rectangle"`.
   - **Edges** — the relationships/messages/transitions, each `{ from, to, label }`
     by node `id`. Direction matters: it drives the layout and the arrowhead.
   - For a **sequence/flow**, order the edges as the steps happen (1→2→3…); the
     layered layout reads top-to-bottom along edge direction.

2. **Create or reuse a document.** `create_document` (keep the `id` and its
   `canvasPageId`), or use an existing relay `docId` the user names and get a
   canvas page id from `get_document(docId).pages[0].id`.

3. **Generate the diagram.**
   `generate_diagram(docId, canvasPageId, nodes, edges, layout, routing)`:
   - `nodes`: `[{ id, label, kind? }]` (unique ids; min 1; up to 500).
   - `edges`: `[{ from, to, label? }]` (up to 1000; every endpoint must name a node).
   - `layout`: `"layered"` (default with edges — best for flow/architecture/sequence)
     or `"grid"` (for an unconnected set of nodes).
   - `routing`: `"orthogonal"` (default — right-angle paths around shapes, with
     waypoints) or `"straight"` (plain lines).
   - `key`: pass one, such as the diagram's slug, so a retried call can't draw a
     second copy: a repeat is refused with `ERR_DIAGRAM_EXISTS`. To redraw it,
     `delete_shapes` the old ids first.
   - Returns `{ nodes: { id: shapeId }, edges: [connectorId], layout, routing }`.

4. **Refine if asked.** To rename/recolor/resize a specific node, look up its shape
   id in the returned `nodes` map and call `update_shape(docId, canvasPageId, id,
   patch)` with a subset of `{ x, y, w, h, text, style }`. To add a stray connector
   the graph missed, use `connect(docId, canvasPageId, fromId, toId, label)` with
   `routing: "orthogonal"`, so it routes around the other shapes like the rest.

5. **Confirm.** `get_page(docId, canvasPageId)` to see the placed shapes, or
   `get_document` to check `shapeCount`. Report what you drew.

## Tips

- **Don't pass coordinates.** Let `generate_diagram` lay things out; hand-placing
  fights the router. Only `update_shape` x/y for deliberate nudges.
- Parallel edges between the same two nodes are automatically staggered, and
  self-loops get a clean path — model them naturally.
- Styling is inline per shape (`style: { fill, stroke, strokeWidth, labelColor }`,
  or `"AUTO"`). There's no saved style-profile over MCP.
- **Notation shapes:** for a flowchart decision, a UML lifeline or actor, an ERD
  entity and the like, add the library shape by type:
  `add_shape(docId, canvasPageId, { kind: "library", type, x, y, text, props })`.
  `list_shapes` lists the types (`query: "decision"`), their default sizes and
  the `props` each takes; an unknown or unaccepted prop is dropped and reported
  in `fixes`.
- **Frames:** to group part of a diagram under a title, add a frame
  (`kind: "library"`, `type: "frame"`, its title as `text`) and place shapes
  inside its bounds. Page reads give each shape inside a frame that frame's id
  as `frame`; in the editor, moving the frame moves what's inside it.
- If the description is really two diagrams (e.g. a high-level map + a detailed
  sequence), make two and put each on its own canvas page for legibility.
