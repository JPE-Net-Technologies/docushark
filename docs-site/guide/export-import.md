---
title: Export and import
description: Export a document as a PDF, a picture or a .docushark file, back up everything, and import diagrams from Mermaid, draw.io and Excalidraw.
---

# Export and import

| To get | Do this |
|---|---|
| A PDF of your writing, with the diagrams in it | **Share → Export to PDF…** |
| A picture (PNG or SVG) of a diagram | Select the shapes, right-click, and choose **Export Selection…** (or **Export Frame…** on a frame) |
| The editable document as one file | **Share → Download a copy**, or select it in **Documents** and click **Export** |
| A backup of your documents and settings on this device | **Settings → Backup & Restore** |
| Shapes from Mermaid, draw.io or Excalidraw | **Tools → Import diagram…** |

## PDF {#pdf}

**Share → Export to PDF…** (also in **Tools**, and **PDF** beside **Paper** while [Paper Mode](./write#paper-mode) is on) prints your writing pages in order, with their formatting, tables, equations, images, code, task lists and the [diagrams you've put in them](./write#diagrams). Fields show their values, and the [document font](./write#document-font) is embedded, so the PDF looks the same wherever it's opened.

**Canvas pages aren't printed** unless you turn them on: under **Advanced options → Embed Diagram**, tick **Enable**. Every canvas page with something on it is then added, before or after the writing, so a diagram that's also in your writing prints twice. A PDF always has all the writing pages; you can't yet pick some of them.

Start from a **preset**:

- **Report**, the default: a table of contents, "Page X of Y" numbers, bookmarks and high-quality images.
- **Paper**: wide margins, plain page numbers and print-quality images, with no cover or contents.
- **Handout**: narrow margins and nothing extra, for the smallest file.

A preset sets the margins, the cover, contents, page numbers and bookmarks, and the image quality. It leaves the page size and orientation as they are. Change anything a preset sets, and it shows as Custom. **See these pages in Paper Mode** shows the pages in the editor before you export, when the writing is on screen in the Relaxed layout.

The dialog sets:

- **Page size** (A4, Letter, A3 or Tabloid) and **orientation**. These and the margins are the document's page setup, also in **Aa** on the ribbon, where [Paper Mode](./write#paper-mode) shows the pages they make.
- **Image quality:** Standard (150 DPI), High (200 DPI) or Print (300 DPI). It sets how sharp SVG images are, and the icons and labels printed as pictures in diagrams; photos and other pictures keep all their pixels whichever you choose.
- Under **Advanced options**:
  - **Margins**, **page numbers**, a **table of contents**, and a **PDF outline**, the bookmarks a PDF reader shows beside the pages.
  - A **cover page** with a title, version, author, date, description and your logo.
  - **Embed Diagram**, which adds the canvas pages: where they go, their scale, and whether they keep the canvas's dark background in the dark theme. **One page per frame** prints each [frame](./draw#frames) on a canvas page, with what's in it, on a page of its own, top to bottom; shapes outside every frame are left out, and a canvas page without frames prints whole.

### What looks different in a PDF {#pdf-differences}

**Languages.** Some scripts can't go into a PDF's text yet: those that join or reorder their letters, such as Arabic, Hebrew, Thai and the Indic scripts. In your writing those characters are left out and the rest of the line is kept, and the export says so. Labels in diagrams do print them, as a picture of the label. Chinese, Japanese and Korean print in Noto Sans, in the regular weight. The first export that needs it downloads the font, about 10 MB for Chinese and Japanese and 6 MB for Korean, and keeps it, so later exports work offline.

**Attached files and linked images.** A file attached in your writing prints as its name and size. An image still linked to a website is left out; upload it to have it printed.

**Page breaks** fall where they would in a printed book. A heading moves to the next page rather than sit alone at the foot of one. A table that runs onto another page repeats its header row, and long code blocks and tall table rows continue on the next page.

**Emoji and equations** print as small pictures, as they look on screen, which can't be selected or searched.

**Diagrams** print as shapes and text rather than as pictures, so they stay sharp at any zoom and their labels can be selected and searched, except that:

- An equation, or a label in Chinese, Japanese or Korean, with emoji, or in a script such as Arabic or Hebrew, prints as a picture of the label.
- A class or entity name too long for its box is set smaller to fit, where the canvas narrows its letters.
- Shadows are left out, and a gradient or pattern fill prints in its first colour.

## Pictures: PNG and SVG {#images}

Select the shapes you want (`Ctrl+A` selects the whole page), right-click one, and choose **Export Selection…**. Then pick:

- **PNG**, a picture for an email, a slide or a document. **Scale** sets the resolution; 2× suits most screens, 3× suits print.
- **SVG**, which keeps shapes sharp at any size and text as real text. Every shape is drawn as the canvas draws it, icons and library shapes included. Text names its font rather than embedding it, so a computer without that font shows the text in one of its own, and shadows are left out. Use it for websites, or to edit the diagram further in a tool such as Inkscape or Illustrator.

Both let you choose a background, or none, and how much space to leave around the shapes. Only canvas shapes are exported; for your writing, use the PDF.

## .docushark files {#docushark-files}

A `.docushark` file holds one whole document, with its images and attached files, ready to open in DocuShark. For a workspace document, [make it available offline](./organize#offline) first: a file that isn't on this device yet is left out.

- **Export:** **Share → Download a copy** saves the open document as a file. To export several, in **Documents**, point at a document's card and tick the box that appears; tick others to add them. Then click **Export** in the bar. Each document downloads as its own file, and DocuShark asks first when you've picked several.
- **Import:** in **Documents**, click **Import**, beside **New**. (On a phone, it's **Import a document…** in the menu beside **New**.) The file opens as a new document, files and all.

To work on a document with someone, [sharing it in your workspace](./share#share-a-document) is usually better than sending a file.

## Back up this device {#backup}

**Settings → Backup & Restore** saves your work on this device to one `.docushark-backup` file. Choose what to include, check the size, and click **Export Backup**. Make one before you move to a new computer.

- **It holds** your local documents and the workspace documents you've opened on this device, with their images and files; your settings, style profiles and recent colours; and your own shape libraries and icons.
- **It leaves out** the Trash, collections, your spelling dictionary, workspace documents you've never opened here, and your theme, layout and interface size.

To restore, import the backup, see what it holds, and choose:

- **Merge** adds what's in the backup. For a document, style profile or shape library that's in both places and different, you choose whether to keep what's here, replace it, or keep both. Settings and recent colours from the backup take the place of yours.
- **Replace** puts the backup in place of what's here. It asks first, and says how many documents that changes.

What happens to your documents:

- **What you have now moves to the [Trash](./organize#history-and-trash).** That goes for a document that goes back to an older version, and for one that isn't in the backup when you choose **Replace**. The Trash keeps 50 documents, for 7 days. When there are more, **Replace** says how many are deleted for good: first those already in the Trash, then those you edited longest ago.
- **Workspace documents stay as they are**, in your workspace and on this device, and so do a workspace's style profiles. One from a workspace that isn't open here comes back as a personal copy. On a new computer, sign in to your workspace before you restore.
- **A backup changes only what it holds.** One with just your settings leaves your documents alone.

::: warning
Settings, recent colours, style profiles and shape libraries don't go to the Trash: **Replace** overwrites yours for good. Export a backup of this device first if you may want them back.
:::

## Import {#import}

**Diagrams** from other tools arrive as real, editable shapes and connectors, not as a flat picture:

| From | Files |
|---|---|
| Excalidraw | `.excalidraw` |
| draw.io | `.drawio` |
| Mermaid | `.mmd` and `.mermaid` (flowcharts, class, ER, state and sequence diagrams) |

Choose **Tools → Import diagram…**, drop the file onto the canvas, or paste Mermaid text straight onto it. DocuShark lays out the result and joins the connectors to the shapes' edges.

- **Flowcharts** keep their nodes' shapes: a database comes in as a cylinder and a hexagon as a hexagon, and from draw.io so do documents, processes, clouds, notes and actors. A shape DocuShark doesn't have comes in as a box with its label. A Mermaid subgraph becomes a group.
- **Class diagrams** become UML classes with their attributes and methods, and **ER diagrams** ERD entities with their attributes and crow's-foot relationships.
- **State diagrams** become rounded boxes joined by their transitions, with start and end points, choices, forks and joins. A composite state becomes a group.
- **Sequence diagrams** become lifelines, with each message an arrow at its own height, activation bars, notes, and loops and alternatives as frames.

If the source uses something DocuShark can't convert yet, such as a Mermaid Gantt chart, the import still finishes and a short report lists what was left out.

Everything else has its own way in:

- **Documents:** `.docushark` files, as [above](#docushark-files).
- **Images and other files:** attach them in your writing or drop them onto the canvas ([Write → Files](./write#files)).
- **Notion pages:** mirror them into a workspace document ([Organize → Pages from Notion](./organize#mirrored-pages)).
- **Text from Word, Google Docs or the web:** paste it ([Write → Copy and paste](./write#copy-and-paste)).
