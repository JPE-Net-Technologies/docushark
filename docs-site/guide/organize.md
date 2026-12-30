---
title: Organize
description: Pages inside a document, collections and tags across your library, undo, version history and the Trash, and working offline.
---

# Organize

There are two levels to keep in order: the pages inside a document, and the documents in your library. This page covers both, then the safety nets that let you undo, go back to an earlier version or recover a deleted document, and how documents work offline.

## Pages {#pages}

A document holds two kinds of pages: **writing pages** and **diagrams**. A new document starts with one of each, and each page's content is its own. Every page has a tab in the **page strip** under the top bar, in every layout: the writing pages first, then the diagrams after a divider.

- **Click a tab** to open its page. The page opens where it's shown: in Relaxed, a diagram switches to **Canvas** and a writing page to **Write** (Split shows both); in the other layouts, a writing page opens the document panel if it's hidden.
- **The lit tab** is the page on screen. Where your writing and the canvas both show, two tabs are lit, one of each kind.
- **A page's name** comes from its first heading, the way a browser tab takes its title from the page, until you rename it. A page with no heading is "Page 2" or "Diagram 2".
- **Add a page** with **+ Page**, which asks whether you want a writing page or a diagram, and offers **New page from Notion…** when Notion is connected.
- **All pages**, the arrow after **+ Page**, lists every page, with search: type part of a name, then pick the page, or press `Enter` for the one highlighted. It's the way to a page whose tab has scrolled out of the strip.
- **A page's menu** has **Rename**, **Color** and **Add a subpage** (writing pages), **Duplicate** and **Delete page**. Open it with the **⋯** on the tab, by right-clicking the tab, by pressing and holding it on a touch screen, or with `Shift+F10` on a focused tab. `F2` or a double-click on the tab also renames, and `F2` renames the page you're on from anywhere else too, your writing included, though not from a field such as a search box.
- **Duplicate** puts a copy, named "… (Copy)", right after the page and its subpages, and opens it. Subpages are copied too, and links between the copied pages lead to the copies.
- **Delete page** removes the page straight away. For ten seconds, **Undo** in the message that appears brings it back. A page with subpages takes them with it, and the menu says how many; one **Undo** brings them all back. A document always keeps at least one page of each kind.
- **Rest the pointer** on a tab to see the page's full name, its length, and where it falls in the PDF.
- **Reorder** writing pages by dragging their tabs; reorder diagrams, or any page, in the Pages sidebar.
- **From the keyboard**, `Alt+PgDn` and `Alt+PgUp` step to the next and previous page, writing pages and then diagrams, and `Ctrl+K` finds a page by name. See [Keyboard shortcuts](./keyboard-shortcuts#everywhere).
- **Full screen** hides the strip, as a browser's does. In Relaxed it's the last button on the strip; in the other layouts it's in the document panel's header, beside **Hide editor**. `Esc` leaves it.

**Subpages.** A writing page can have subpages, such as a chapter's sections. Choose **Add a subpage** from its menu, or drag a tab onto a group's tabs. The strip shows a page and its subpages as a group: a coloured chip with the page's name and how many pages it holds, then the group's tabs with a line under them.

- **Click the chip** to fold the group, and again to unfold it. While it's folded, the page you have open keeps its tab.
- **Drag the chip**, or the group's first tab, to move the whole group. Drag any other tab into or out of a group; dropping on a tab's left or right half puts the page before or after it.
- **Without dragging:** a page's menu has **Subpage of…** to join a group, and **Move out of** to leave one.
- **The PDF** prints a page's subpages right after it.
- **One level:** a subpage can't have subpages of its own, and a page with subpages can't join another group. The Pages sidebar and the phone's Pages sheet show every page under its parent.

**On a phone**, or in any small or short window in the Relaxed layout, a page bar takes the place of the strip. Its arrows step through every page, writing pages first and then diagrams, and tapping the page's name opens **Pages**: find a page, add one (it asks whether you want a writing page or a diagram), reorder pages with their handles, or use any page's **⋯**. A writing page's colour shows beside its name there and in the page bar. Choosing a diagram opens the canvas, and choosing a writing page opens the text.

Treat pages as the sections of one piece of work, ordered from overview to detail: "Overview", "Data model", "API flow". A PDF prints the writing pages in order, and the diagrams too if you choose; see [Export and import](./export-import#pdf).

**The Pages sidebar** lists the same pages down the side, with subpages under their page. Open it with the sidebar button beside **All pages**. On a wide window it docks on the left in the strip's place and stays there in that layout, until you choose **Show as tabs** in its header; on a narrower one it opens over the page and closes once you pick a page. Click a page to go to it, or drag pages to reorder them; a page's **⋯** also has **Move to…**, to reorder without dragging, and the header has **+ Page**. The layout button's **Panels** section and **Show or hide the Pages sidebar** in the command palette turn it on too.

### Pages from Notion {#mirrored-pages}

A **mirrored page** shows a live, read-only copy of a Notion page inside a workspace document. It needs the Notion integration, connected from your account's **Integrations** page, and only pages you've shared with DocuShark in Notion can be found.

- **Add one** with **Tools → New page from Notion…** (or from the command palette), then search for the page. To start a whole document from a page, use the arrow beside **New** in Documents and choose **From Notion…**: the new document is named after the page, which is its only writing page.
- **A banner** above the page names the source and when it last synced, with **Refresh**, **Open in Notion** and **Detach**. Detach turns it into an ordinary editable page with the content as last synced; it can't be undone.
- **Subpages:** open the tab's menu (its **⋯**, or a right-click) and choose **Add subpages…** to mirror the source's subpages too, a few levels deep if you like. They show as a group in the strip, and the Pages sidebar shows them under their parent, with how long ago each synced, **Refresh all**, and a button to put pages back in the source's order. A mirrored page's subpages come from Notion: it takes no subpages of your own, and it stays in its Notion group. **Duplicate** makes an ordinary page that no longer follows its source.

Headings, lists, tables, images and attachments come across; anything the import can't represent is reported when the page is added. Mirrored pages aren't offered in a local document, because they live in your workspace.

## Collections and tags {#collections-and-tags}

Your library answers two questions:

- **Where does this document live?** Its **collection**, like a folder. A document sits in one collection at most, and it needn't be in any.
- **What is it about?** Its **tags**. A document can carry up to 20, and each tag keeps the same colour everywhere.

**Collections** are listed on the left of **Documents**. Click one to see only its documents; the top of the page says where it lives. While you're signed in, they're listed in two groups:

- **Under your workspace's name** are the workspace's own collections, the same for everyone in it. Each workspace has its own, so the group changes when you switch workspace.
- **Under This device** are yours alone. They're there whichever workspace you're in, and when you're signed out.

To make a collection, use the **+** beside the heading. When you can add to a workspace, **Save in** asks which of the two groups it's for. Its **⋯** menu renames it, gives it a colour or deletes it. Deleting a collection never deletes its documents: they stay in your library, in no collection. A workspace's collection goes for everyone in that workspace.

To put a document in a collection, open the **⋯** menu on its card and choose **Move to collection**. With several documents selected, the selection bar's **Add to collection** moves them all. In a workspace you can move the documents you can edit, and if you can only view the workspace, its collections are there to look through, not to change.

To see the whole library grouped by collection, choose **View → Group by → Collection**. The documents in no collection come last, under **Unassigned**.

**Tags** are added from a card's **⋯ → Edit tags…** (type a tag and press `Enter`, or pick one you've used before), or with **Add tags** for a whole selection.

**Search** matches names and tags. Start with `#` to search tags only, such as `#research`; clicking a tag on a card does that for you. Press `/` anywhere in the library to jump to the search box.

A collection takes only documents from where it lives: a workspace's collection takes that workspace's documents, and a collection on this device takes the documents on this device. So a document that moves between the two, or comes back from the Trash, arrives in no collection. Tags describe the document itself and always go with it.

## Undo, version history and the Trash {#history-and-trash}

**Undo** (`Ctrl+Z`) and **Redo** (`Ctrl+Shift+Z`) step through your recent changes, one action at a time. Each page keeps its own history, which starts afresh when you reload. In a shared document, undo takes back only your own changes, never someone else's.

**Version history** covers documents in a workspace that you can edit; someone who can only view a document doesn't see its earlier versions. DocuShark saves versions for you as a document changes: at most one every 10 minutes while it's being edited, one when the last person leaves it, and one before anything that risks losing content. A document that hasn't changed since its last version gets no new one, however often it's opened. It keeps the 20 most recent, and older ones go as new ones are saved. Versions belong to the document, so deleting the document deletes them: a document restored from the Trash comes back without them.

Open it from **Tools → Version history**, or from **Version history** on the document's card; it needs a connection. Opening it saves the document as it is now, so the list starts from the present. That version replaces the one saved the last time the list was opened, so opening it never pushes older versions out. Versions are grouped by day; select one to see its pages, named as their tabs are, with the shape and word counts the editor shows for them, and how it differs from now. Then:

- **Restore** brings the document back to that point, in place: it keeps its name and its link, and anyone with it open sees the change, like any other edit. The version's pages, writing, diagrams, references, fields and document settings come back as they were; the document's name, tags, collection, whiteboard notes and PDF settings stay as they are now. DocuShark asks you to confirm first. Only the document's owner or a workspace owner can restore; anyone else sees why, and can use Save to local instead. A restore can be undone: the document as it was just before the restore is saved as a version first.
- **Save to local** makes a local copy of that version, with its images and files, and leaves the original alone. It's also the closest thing to a save point: there's no "save a named version" yet, and local documents have no version history.

**Deleting** from a card's **⋯** menu is quick and recoverable. A local document goes to the Trash at once, with an **Undo** in the message for 8 seconds. A workspace document asks first, because it disappears for everyone; a copy goes to your Trash. **Delete permanently…** skips the Trash and always asks.

The **Trash**, on the left of Documents, restores a document (as a local document, outside any collection) or deletes it for good. It belongs to this device, so a document you delete here isn't in the Trash on another one, and it keeps up to 50 documents, for 7 days each.

## Several tabs or windows {#several-tabs}

DocuShark can be open in more than one tab or window. What you do in one shows in the others: documents and collections, style profiles, shape libraries and icons, and what you write in a document that's open in both.

If you change the same document on this device in two of them before either has saved, both versions stay. One keeps its name, and the other becomes a document of its own, such as "Field notes (other version)". A workspace's documents don't need this: changes made at the same time are merged.

## Offline {#offline}

DocuShark works offline, but what's available depends on where a document lives:

- A **local** document is always available, because it's kept on this device.
- A **workspace** document is available offline once it's on this device. Opening it keeps a copy here, though files and images you haven't viewed may be missing; making it available offline (below) fetches everything. Changes you make offline sync when you're connected and signed in with the document open. If the document was deleted while you were away, or you lost access to it, your changes go to your Trash instead, where you can restore them as a personal copy. When you sign out, a workspace document you have open stays open: what you change syncs the next time you sign in to that workspace and open it.

::: warning On a computer you share
Signing out keeps the offline copies of your workspace documents, and anyone who uses this browser can open them. To clear them, **before** you sign out click your workspace's name at the top left of Documents and choose **Manage cloud connection → Remove from this device…**. It asks first: changes that haven't synced yet go too. The workspace itself stays as it is, for you and everyone in it. Images and files stay until you click the storage card at the bottom of the Documents sidebar and choose **Manage files and icons on this device → Clean Up**.
:::

Before a flight or a site visit, choose **Make available offline** from the document's ⋯ menu in Documents, or click the cloud icon on its card. DocuShark downloads the document and every file and image in it, and the card counts the files as they arrive, so you can keep editing without a connection. Open the document once first if nobody in your workspace has yet: until someone does, it can only be read offline. If some files fail to download, the document still works, and **Finish saving offline** in the same menu tries the rest again.

A workspace document that isn't fully on this device can't be edited while your workspace can't be reached, for example when the connection goes while you're opening it for the first time. DocuShark says so where the editing tools would be, and you can still read what's here. You can edit it as soon as it opens from your workspace.

Should your workspace ever lose a document's content, the document stays in its list, and opens read-only with the copy on this device, if there is one. **Put this copy back** makes that copy the document again, for everybody. DocuShark asks first if the workspace knows of later changes than this copy has, or if it can't tell, since another device may have a newer one. It also asks if the text could end up in the document twice, which happens when somebody still has the document open: they should close it first. If this device had two versions of the document, the other one is kept as a local document. If someone else's copy goes back first, the document opens with that one, and what's different in yours is merged into it or kept as a local document.

To see what's kept on this device, click the storage card at the bottom of the Documents sidebar. **Offline copies** lists the workspace documents you can open offline, and **Remove**, while you're signed in, takes one off this device, with the images and files nothing else here uses. The document stays in your workspace, and opening it keeps a copy again. A copy stays while its document is open, while your workspace can't be reached, and while it has changes or files still to be sent. Whiteboard notes and PDF settings don't sync. If this copy's are different, DocuShark asks first: without the copy, the document goes back to the ones in your workspace. DocuShark keeps copies of up to 50 documents for each workspace, or 50 MB of them without their files; past that, the ones used longest ago go first, even those you made available offline.

Each document shows its state in a badge:

| Badge | Meaning |
|---|---|
| **Synced** | Up to date with your workspace. |
| **Syncing** | Changes are going up or down right now. |
| **Pending** | Changes are waiting to go up. |
| **Offline** | Usable here, but your workspace can't be reached. If you changed it, open it when you're back online so its changes sync. |
| **Idle** | Not open right now; it syncs as soon as you open it. |
| **Error** | The last sync failed. |
| **Personal** | Kept on this device only, so there's nothing to sync. |
