---
title: Export and import
description: Export a document as a PDF, a picture or a .docushark file, back up everything, and import diagrams from Mermaid, draw.io and Excalidraw.
---

# Export and import

| To get | Do this |
|---|---|
| A PDF of the whole document | **Share → Export to PDF…** |
| A picture (PNG or SVG) of a diagram | Select the shapes, right-click, and choose **Export Selection…** (or **Export Frame…** on a frame) |
| The editable document as one file | **Share → Download a copy**, or select it in **Documents** and click **Export** |
| A copy of everything, for a new computer | **Settings → Backup & Restore** |
| Shapes from Mermaid, draw.io or Excalidraw | **Tools → Import diagram…** |

## PDF {#pdf}

**Share → Export to PDF…** (also in **Tools**, and **PDF** beside **Paper** while [Paper Mode](./write#paper-mode) is on) prints the whole document: every prose and canvas page in order, with the formatting, tables, equations, images, embedded diagrams, code and task lists. Fields show their values, and the [document font](./write#document-font) is embedded, so the PDF looks the same wherever it's opened.

Pages break where they would in a printed book:

- A heading moves to the next page rather than sit alone at the foot of one, unless what follows it is a page tall on its own (a full-page image, say).
- A table that runs onto another page repeats its header row at the top.
- Long code blocks and tall table rows continue on the next page.

Chinese, Japanese and Korean text prints in Noto Sans. The first export that needs it downloads the font, about 10 MB for Chinese and Japanese and 6 MB for Korean, and keeps it, so later exports work offline. Lines in these languages break between characters, as they do on screen. Bold and italic text in them prints in the regular weight.

Emoji and equations print as small pictures, as they look on screen. They can't be selected or searched in the PDF.

Some text can't go into a PDF yet: scripts that join or reorder their letters, such as Arabic, Hebrew and the Indic scripts. When a PDF leaves something out, the export says what.

Diagrams print as shapes and text rather than as pictures, so they stay sharp at any zoom and their labels can be selected and searched. A few things print differently from the canvas:

- An equation, or a label in Chinese, Japanese or Korean, with emoji, or in a script such as Arabic or Hebrew, prints as a picture of the label. It looks the same, but it can't be selected or searched.
- A class or entity name too long for its box is set smaller to fit, where the canvas narrows its letters.
- Shadows are left out, and a gradient or pattern fill prints in its first colour.

Pick a **preset** to start from:

- **Report**, the default: a table of contents, "Page X of Y" numbers, bookmarks and high-quality images.
- **Paper**: wide margins, plain page numbers and print-quality images, with no cover or contents.
- **Handout**: narrow margins and nothing extra, for the smallest file.

A preset sets the margins, the cover, contents, page numbers and bookmarks, and the image quality. It leaves the page size and orientation as they are. Change any of them under **Advanced options**, and the preset shows as Custom. **See these pages in Paper Mode** shows the document as these pages in the editor before you export, when the writing is on screen in the Relaxed layout.

The dialog sets:

- **Page size** (A4, Letter, A3 or Tabloid) and **orientation**. These and the margins are the document's page setup, also in **Aa** on the ribbon, where [Paper Mode](./write#paper-mode) shows the pages they make.
- **Image quality:** Standard (150 DPI), High (200 DPI) or Print (300 DPI). It sets how sharp SVG images are, and the icons and labels printed as pictures in diagrams; photos and other pictures keep all their pixels whichever you choose.
- Under **Advanced options**:
  - **Margins**, **page numbers**, a **table of contents**, and a **PDF outline**, the bookmarks a PDF reader shows beside the pages.
  - A **cover page** with a title, version, author, date, description and your logo.
  - How diagrams appear, including whether they keep the canvas's dark background in the dark theme. **One page per frame** prints each [frame](./draw#frames) on a canvas page, with what's in it, on a page of its own, top to bottom; shapes outside every frame are left out, and a canvas page without frames prints whole.

## Pictures: PNG and SVG {#images}

Select the shapes you want (`Ctrl+A` selects the whole page), right-click one, and choose **Export Selection…**. Then pick:

- **PNG**, a picture for an email, a slide or a document. **Scale** sets the resolution; 2× suits most screens, 3× suits print.
- **SVG**, which keeps shapes sharp at any size and text as real text. Every shape is drawn as the canvas draws it, icons and library shapes included. Text names its font rather than embedding it, so a computer without that font shows the text in one of its own, and shadows are left out. Use it for websites, or to edit the diagram further in a tool such as Inkscape or Illustrator.

Both let you choose a background, or none, and how much space to leave around the shapes. Only canvas shapes are exported; for your writing, use the PDF.

## .docushark files {#docushark-files}

A `.docushark` file holds one whole document, with its images and attached files, ready to open in DocuShark.

- **Export:** **Share → Download a copy** saves the open document as a file. To export several, in **Documents**, point at a document's card and tick the box that appears; tick others to add them. Then click **Export** in the bar. Each document downloads as its own file, and DocuShark asks first when you've picked several.
- **Import:** in **Documents**, click **Import**, beside **New**. (On a phone, it's **Import a document…** in the menu beside **New**.) The file opens as a new document, files and all.

To work on a document with someone, [sharing it in your workspace](./share#share-a-document) is usually better than sending a file.

## Back up everything {#backup}

**Settings → Backup & Restore** saves everything on this device to one `.docushark-backup` file: your local documents, their images and files, your settings, style profiles, recent colours, shape and icon libraries, and panel layouts. Choose what to include, check the size, and click **Export Backup**. Documents in your workspace are kept there, not in the backup.

To restore, import the backup, see what it holds, and choose to **Merge** it with what's already here or **Replace** everything. Make a backup before you move to a new computer.

## Import {#import}

**Diagrams** from other tools arrive as real, editable shapes and connectors, not as a flat picture:

| From | Files |
|---|---|
| Excalidraw | `.excalidraw` |
| draw.io | `.drawio` |
| Mermaid | `.mmd` and `.mermaid` (flowcharts, class, ER, state and sequence diagrams) |

Choose **Tools → Import diagram…**, drop the file onto the canvas, or paste Mermaid text straight onto it. DocuShark lays out the result and joins the connectors to the shapes' edges, so it lands tidy. Nodes keep their shapes: a database comes in as a cylinder, a hexagon as a hexagon, and from draw.io so do documents, processes, clouds, notes and actors. One DocuShark has no shape for comes in as a box with its label. From Mermaid, a subgraph becomes a group, a class a UML class with its attributes and methods, an ER entity an ERD entity with its attributes and crow's-foot relationships, and a state diagram's states rounded boxes joined by their transitions, with start and end points, choices, forks and joins, and a composite state a group. A sequence diagram's participants become lifelines, each message an arrow at its own height (as Mermaid draws it: calls, replies, asynchronous and lost messages), with activation bars, notes, and loops and alternatives as frames. If the source uses something DocuShark can't convert yet, such as a Mermaid Gantt chart, the import still finishes and a short report lists what was left out.

Everything else has its own way in:

- **Documents:** `.docushark` files, as [above](#docushark-files).
- **Images and other files:** attach them in your writing or drop them onto the canvas ([Write → Files](./write#files)).
- **Notion pages:** mirror them into a workspace document ([Organize → Pages from Notion](./organize#mirrored-pages)).
- **Text from Word, Google Docs or the web:** paste it ([Write → Copy and paste](./write#copy-and-paste)).
