---
title: Draw
description: The canvas from top to bottom — moving around, drawing and arranging shapes, labels and styles, connectors, shape libraries, software diagrams and the whiteboard.
---

<script setup>
import { data } from './shape-libraries.data.ts'
</script>

# Draw

Canvas pages are for diagrams: a flowchart, an architecture, a data model, a sequence of calls or a quick sketch. A canvas has no edges. Click **Canvas** at the top to give it the whole window, or **Split** to keep your writing beside it.

## Move around {#move-around}

| To | With a mouse | With a trackpad | With the keyboard |
|---|---|---|---|
| Pan | Scroll; `Shift`+scroll moves sideways. Or drag with the middle button. | Scroll with two fingers | `W` `A` `S` `D`, or the arrow keys when nothing is selected |
| Zoom | `Ctrl`+scroll (`Cmd` on a Mac), towards the pointer | Pinch | `Q` and `E` |

With the **Pan** tool (`H`), drag anywhere to move the canvas: the drawing goes with the pointer, and nothing is selected. On some Linux systems a trackpad pinch doesn't zoom; `Q` and `E` always do.

On a touch screen, drag two fingers to pan and pinch to zoom. A press waits a moment for a second finger before it selects a shape. If panning or zooming still selects one, raise **Two-finger wait** in [Settings → General](./make-it-yours#settings).

The zoom controls sit at the canvas's bottom right. **−** and **+** step the zoom, clicking the percentage returns to 100%, and **Zoom to fit** frames every shape. Press and hold the percentage to see the whole diagram, and let go to return to where you were.

The **minimap** button beside them shows the whole page in miniature. Drag the outlined box to move the view, click elsewhere on the minimap to glide there, or scroll over it to zoom. It's most useful on large diagrams.

**Grid and guides.** A moving shape snaps to the grid and to other shapes: pink dashed **smart guides** show when its edges or centre line up with another shape's. **Settings → Appearance → Grid opacity** sets how visible the grid is; at 0% it's hidden, though shapes still snap to it.

## Draw shapes {#tools}

The tool row above the canvas holds the tools. Rest the pointer on one for its name and shortcut.

| Tool | Key | How to use it |
|---|---|---|
| **Select** | `V` | Click a shape to select it; `Shift`+click adds or removes one; drag across empty canvas to select an area. |
| **Pan** | `H` | Drag to move the canvas. |
| **Rectangle** | `R` | Drag to draw. Hold `Shift` for a square. |
| **Ellipse** | `O` | Drag to draw. Hold `Shift` for a circle. |
| **Line** | `L` | Drag from start to end. |
| **Pen** | `P` | Draw freehand. See [Draw freehand](#pen). |
| **Connector** | `C` | Drag from one shape to another. See [Connectors](#connectors). |
| **Text** | `T` | Click where the text should go, and type. |
| **Shape library** | | Pick from basic shapes, flowchart, UML, ERD and other shapes. See [Shape libraries](#shape-libraries). |
| **Insert icon shape** | | Pick from cloud-provider and technology icons. |
| **Embed files** | | Add files to the canvas. See [Write → Files](./write#files). |

Right-click empty canvas, or press and hold it on a touch screen, for **Paste here**, **Add text here** and **Add shape here** (a rectangle, an ellipse or a diamond), plus **Undo**, **Redo**, **Select all**, **Zoom to fit** and **Zoom to 100%**.

## Draw freehand {#pen}

Press `P`, or choose the **Pen**, and draw: each stroke is written when you lift. With a stylus, pressing harder draws a thicker line; with a mouse or a finger, drawing faster draws a thinner one. The Pen stays on for the next stroke until you pick another tool.

Each stroke is one shape: select it by clicking its line, then move, resize, rotate or delete it, and **Undo** takes back one stroke at a time. Its ink is **Automatic** to start, so it reads on a light or a dark canvas, and Properties changes the ink, the opacity and the **Thickness**.

## Select, move and arrange {#arrange}

- **Move** a selection by dragging it. The arrow keys nudge it; hold `Shift` for bigger steps.
- **Resize** by dragging a handle. Hold `Shift` to keep the proportions; some library shapes and icons always keep theirs.
- **Rotate** by dragging the round handle above the shape. Hold `Shift` to turn in steps of 15°.
- **Copy and paste** with `Ctrl+C` and `Ctrl+V`; a pasted copy lands slightly offset so you can see it.
- **Align and distribute:** select two or more shapes, and Properties shows buttons to line them up by their edges or centres, or space them evenly. The same actions are in the command palette (`Ctrl+K`).
- **Tidy a diagram:** select a shape, press `Ctrl+Shift+A` to select everything connected to it, then `Ctrl+Shift+L` to lay it out from top to bottom. There are [other layouts](#auto-layout) too.
- **Stacking:** right-click a shape and choose **Bring to Front** or **Send to Back**, or drag it in the **Layers** panel. The list shows the front first, and a line marks where a dragged row will land: drop on a row's upper half to put it above that row, on its lower half to put it below, or on the middle of a group's row to put it in the group, in front. To move several, select them and drag one: they move together, keeping their order. Dragging near the top or bottom of the list scrolls it. On a touch screen, drag a row by its grip, the dotted mark at its start.
- **Layers** lists every shape on the page, front to back. In Designer, Technician and Power it's a tab beside **Properties**; **Show layers** in the command palette opens it in any layout. Select a shape on the canvas and the list shows its row, opening the groups it's in. On the tab, right-click a row and choose **Show properties** to edit that shape.

Right-click a shape, or press and hold it on a touch screen, for everything else you can do with it: group and ungroup, **Select connected**, **Auto-layout** (with two or more selected; **Radial** also works from one connected shape), stacking, **Paste here**, **Save to Library…**, **Export Selection…** and **Delete**. That selects the shape; if it's already part of your selection, the menu acts on all of it. On a touch screen, tap a submenu such as **Auto-layout** to open it.

### Auto-layout {#auto-layout}

Auto-layout arranges shapes by their connectors. `Ctrl+Shift+L` lays the selection out from top to bottom; the others are in the command palette (`Ctrl+K`):

- **Auto-layout selection (left to right)** puts the flow in a row.
- **Auto-layout selection (radial)** suits a mind map, or a hub with spokes. Select the shape that belongs in the middle, and its connected shapes go on rings around it. With several selected, the most-connected one goes in the middle.
- **Auto-layout canvas** tidies the whole page, laying out each connected diagram and keeping them apart. It's also in the menu when you right-click an empty spot. Shapes with no connectors, groups, locked shapes, and frames with what's drawn on them stay where they are.

**With frames.** A [frame](#frames) moves with everything in it, so a layout never moves a shape into or out of one. Arranging a shape inside a frame together with shapes outside it moves the whole frame. Shapes all inside one frame are arranged inside it, or stay put if they don't fit. To tidy only what a frame holds, drag a box around the frame and its shapes first.

## Groups {#groups}

A group moves and copies as one. Select shapes and choose **Group** on the bar above them, or press `Ctrl+G`; **Ungroup** is in the same place, or `Ctrl+Shift+G`. Groups can hold groups. Deleting a group deletes what's in it; ungroup first to keep the shapes.

- **Work inside one:** double-click it, then the shape you want. The status bar shows **In group**, and its **×** takes you back out.
- **Name it:** choose **Name this group** on the bar, or type the name in **Properties**. The name finds it in **Layers** and when you [put it in your writing](./write#diagrams). It isn't drawn; a **Label**, in Properties, is.
- **Add to it:** right-click a shape in the **Layers** panel and choose **Add to Group**. To move several, select them and right-click one of them.
- **Show it in your writing:** choose **Insert in writing** on the bar. See [Diagrams in your writing](./write#diagrams).

## Frames {#frames}

A frame marks out an area of the canvas under a title: one part of a diagram, a set of ideas, a slide. Find **Frame** in the shape picker's **Basic** category and drag it out around your shapes. It goes behind them and is titled **Frame 1**, **Frame 2** and so on; double-click the title to rename it.

- **What's in a frame** is whatever lies entirely inside its edges. A shape across an edge isn't in it.
- **Move a frame** by its title or its border, or with the arrow keys once it's selected, and everything in it comes along, frames inside it included. Locked shapes stay where they are.
- **Resize a frame** to take shapes in or leave them out: resizing never moves them.
- **Select inside a frame** by dragging across its empty middle, as on the open canvas. To select the frame itself, click its title or its border.
- **Go to a frame** from the command palette (`Ctrl+K`): type its title, and the view moves to it.
- **Export a frame:** right-click it and choose **Export Frame…** for a PNG or SVG of the frame and everything in it.

## Text and labels {#text-and-labels}

**Label a shape** by double-clicking it and typing. **Enter** keeps the label, **Shift+Enter** starts a new line, and **Escape** cancels the edit; clicking elsewhere keeps it too. Connectors take labels the same way. A group's label goes under **Label** in Properties.

**Equations:** start a label with `=` and the rest is read as LaTeX. For example, `=\sum_{i=1}^{n} x_i` draws the sum. LaTeX that can't be read stays as you typed it, in red. PNG, SVG and PDF exports show the equation too; in an SVG it's an embedded image.

**Fonts.** Shapes use the [document font](./write#document-font) until you give one its own. In Properties, choose **Font** under **Label**, or under **Text** for a text box:

- **Document font**, which follows the document's font;
- **Inter**, **Source Serif 4** or **JetBrains Mono**;
- **Caveat**, a handwriting font for notes and sketches.

The **Label** section also sets the size, colour and background of the text, can shrink text to fit its shape, and can nudge the label off centre. In a diamond (a flowchart decision, an ERD relationship), each line of the label takes the diamond's width at its height, and a word too wide for its line shrinks the text.

## Style shapes {#style}

Select a shape and the **selection bar** appears above it:

- **Style profiles** you used last: rest on one to preview it on the canvas, click it to apply it, or use the arrow for the full list.
- **Colours:** fill, outline and text, for whichever the selection has.
- **For a diagram:** [**Group**](#groups) and **Ungroup**, the group's name, and **Insert in writing**.
- **More:** opens **Properties**, which then follows your selection until you close it.

**Properties** shows everything about the selection: its **Style** profile, its **Appearance** (fill, outline and its width, opacity, and for rectangles, rounded corners), its **Label**, an **Icon**, and its **Position**, rotation and **Size**. Groups add a background pattern and a shadow. With several shapes selected, a change applies to all of them.

Every colour control opens the same picker, here and in your writing:

- A clearing choice comes first: **No fill**, or **Automatic** for text, which turns white on a dark fill and black on a light one so the label stays readable when you recolour the shape. New rectangles, ellipses and most library shapes start with Automatic text. Shapes that draw their own text, such as UML classes and ERD entities, write it in black or white to suit their fill unless you pick a text colour. With Automatic text, words a shape writes beside itself, such as a time event's expression, suit what's behind the shape. (In a PDF, an Automatic label on its shape's fill keeps that contrast; other Automatic text prints black, for paper.)
- The palette: ten colour families in five shades each.
- **In this document:** up to eight of the colours its diagrams and writing use, the most used first, so a new shape can match the rest.
- Your recent colours, shared between the canvas and your writing.
- A field for any colour (`#ff6600`, `#f60`, `rgb(255, 102, 0)` or a name such as `crimson`), and **Custom** for choosing one by eye.

If you'd rather not see the bar, turn off **Selection bar** in **Settings → General**; selecting a shape then opens Properties.

To make other shapes match one you like, select it and press `Ctrl+Alt+C` (**Copy style**), then select the others and press `Ctrl+Alt+V` (**Paste style**). Both are in the right-click menu too. The colours, outline, text style and arrowheads go across; the text, size and icon stay. Pasting onto a group changes the shapes in it; to copy from a shape in a group, double-click it first.

To save a look and reuse it across shapes and documents, see [Style profiles](./make-it-yours#style-profiles).

## Connectors {#connectors}

![Rounded process boxes joined by right-angled connectors, with the Properties panel showing a connector's routing mode, connector type, line style, arrows and label.](/screenshots/connectors-pipeline.png)

A connector links two shapes and stays attached as you move them.

**Draw one** with the **Connector** tool (`C`): drag from one shape to another. Start or let go anywhere on a shape and the connector attaches to the side facing the other end; to choose the point yourself, start or let go on one of the shape's connection points: the middle of each side and its centre (the corners are resize handles). UML classes and ERD entities also have a point for each row. On a touch screen the points are larger and easier to hit.

**Shape its path** in Properties, under **Routing**:

- **Straight**, which you start with: the shortest line between the two ends.
- **Orthogonal:** right angles that route around shapes, and re-route as you move things. The safe choice for flowcharts and architecture.
- **Curved:** a smooth curve, which often reads better for loose relationships.

If a path looks awkward, switching its routing is usually the quickest fix. **Rebuild all connector routes**, in the tool row, re-routes every connector on the page. Moving a shape keeps its connectors' sides, so a connector can end up leaving a shape on the side away from the shape it joins; when one does, a dot appears on the button, and its tooltip says how many. A rebuild turns them round.

**Ends and meaning.** Under **Connector Type**, **Arrows** gives you a line style and an arrowhead for each end: one arrow reads as a flow, two as a two-way link, none as a plain association. **ERD** sets the cardinality at each end, and **UML** the relationship, such as inheritance or composition. The [Shape properties](/developer/shape-properties) reference lists every option.

**Label a connector** by double-clicking it; Properties sets where along the path the label sits.

**Draw the same kind again.** The arrow beside the Connector tool picks the style new connectors start with: the routing, arrows or UML, and ERD presets. DocuShark remembers your last choice.

## Shape libraries {#shape-libraries}

**Shape library** in the tool row opens the shape picker. Browse by category or search, and click a shape: it appears in the middle of your view, ready to drag into place. (A shape from one of your own libraries is placed where you next click.) **Insert icon shape** does the same for icons.

The **Basic** category holds the rectangle, the ellipse and text, and also a polygon, a trapezoid, a star, block arrows, a callout, a cylinder, a queue (a cylinder on its side), a cloud, a sticky note and a [frame](#frames). Set a polygon's sides, a trapezoid's long side, a star's points and a block arrow's direction in **Properties**. To point a callout's tail anywhere, drag the square handle at its tip. A sticky note's text shrinks to fit the note.

DocuShark comes with {{ data.libraryShapeCount }} diagram shapes in these libraries:

<table>
  <thead>
    <tr><th>Library</th><th>Shapes</th><th>What it's for</th></tr>
  </thead>
  <tbody>
    <tr v-for="cat in data.libraryCategories" :key="cat.category">
      <td>{{ cat.label }}</td>
      <td>{{ cat.count }}</td>
      <td>{{ cat.description }}</td>
    </tr>
  </tbody>
</table>

<details v-for="cat in data.libraryCategories" :key="cat.category + '-detail'">
  <summary>{{ cat.label }}: every shape</summary>
  <ul>
    <li v-for="shape in cat.shapes" :key="shape.name">
      <strong>{{ shape.name }}</strong><span v-if="shape.description"> — {{ shape.description }}</span>
    </li>
  </ul>
</details>

It also has {{ data.iconCount }} icons: official cloud-provider service icons and common development tools, for architecture diagrams. They keep their brand colours in both the light and dark themes.

<table>
  <thead>
    <tr><th>Icon set</th><th>Icons</th></tr>
  </thead>
  <tbody>
    <tr v-for="cat in data.iconCategories" :key="cat.category">
      <td>{{ cat.label }}</td>
      <td>{{ cat.count }}</td>
    </tr>
  </tbody>
</table>

**Your own libraries.** Right-click a shape and choose **Save to Library…** to keep it in a library of your own. Manage your libraries in **Documents → Shape library**: create, rename and delete them, and export one as a `.json` file to share, or import one someone shared with you. The built-in libraries can't be deleted.

## Software diagrams {#uml-and-erd}

The UML and ERD libraries cover the notations engineers use. Each answers a different question about a system. New UML and ERD shapes start light, a near-white body with a slate outline as UML tools draw them, where flowchart shapes are blue; markers and frames (the activity's **Initial** and **Final** dots, a **System Boundary**) have no fill and an outline that reads on either theme.

- **Class diagrams** (*what are the pieces?*): **Class** boxes with name, attribute and method compartments you fill in from **Properties**, plus **Interface**, **Abstract Class**, **Enumeration**, **Package** and **Note**. Connect them and set the connector's UML relationship.
- **Use case diagrams** (*who does what?*): an **Actor** for each user or outside system, a **Use Case** for each goal, a **System Boundary** around what's in scope, and **Include** and **Extend** between use cases.
- **Activity diagrams** (*what's the workflow?*): **Action** steps between **Initial** and **Final** markers, **Decision** and **Merge** for branches, **Fork** and **Join** for work that runs in parallel, and **Swimlanes** for who owns each step. Start with those; signals, object nodes and the rest are there when a workflow needs them.
- **ERD** (*what's in the database?*): an **Entity** per table (a **Weak Entity** for a table that depends on another), **Attribute** and **Key Attribute** for columns, and either a **Relationship** diamond or a connector whose ERD type sets the cardinality, in crow's-foot notation.

A class or an entity grows to fit as you add or edit its members in **Properties**. To fit one exactly, for instance a box drawn smaller than its members in an older document, select it and choose **Fit to content** from its right-click menu or the command palette. A shape whose size you've locked keeps it: it doesn't grow, and Fit to content leaves it alone.

### Sequence diagrams {#sequence-diagrams}

A sequence diagram shows the order in which things talk to each other, reading down the page as time passes.

1. Place a **Lifeline** for each participant. Its **Head Type** in Properties draws it as an object, an actor, a component, an interface, a database or a queue. The separate **Actor** shape can be a person, a system or an external system.
2. Connect two lifelines with a connector for each message, working down the page.
3. Add an **Activation** bar where a participant is busy handling a message. Activations can nest.
4. Wrap messages in a **Fragment** for a condition: loop, alt, opt, par, break or critical.
5. End a participant's life with a **Destruction** marker.

Select a message to set its meaning in Properties: synchronous or asynchronous, a reply, create or destroy, lost or found. You can add a guard condition such as `[amount > 100]`, which DocuShark places beside the arrow, and turn on message numbers (`1:`, `2:`, `2.1:`). A message from a participant to itself loops out and back on its own.

A lifeline's header widens to fit its name and type as you edit them in **Properties**, and its line stays where it is. A time constraint and a continuation widen to fit their text the same way. **Fit to content** fits them as it does a class.

A typical request: a lifeline for the caller and one for the service, a synchronous message down, an activation on the service while it works, and a reply back. Wrap it in an alt fragment to show the error path too.

Already have a diagram in Mermaid, draw.io or Excalidraw? [Import it](./export-import#import), and DocuShark lays it out for you.

## Whiteboard {#whiteboard}

The whiteboard is a layer of sticky notes for brainstorming, kept apart from your diagram. Open it from **Tools → Whiteboard**, or press `Ctrl+I` when you aren't typing in your writing (where `Ctrl+I` is italic).

- **Add Note** creates a note. Click it to type; `Ctrl+B` and `Ctrl+I` work inside.
- Drag a note to move it, and drag its corner to resize it.
- Each note's colour button offers sixteen colours and your recent ones; the text adjusts to stay readable.
- The **×** on a note deletes it.

Close the whiteboard with `Escape`, by clicking outside it, or with `Ctrl+I`. Notes are kept with the document on this device. Moving the document to a workspace takes its notes along, where others can see them; later ones don't sync. PDFs, pictures and published links leave notes out: the whiteboard is for drafting. A `.docushark` file and a [backup](./export-import#backup) keep them.
