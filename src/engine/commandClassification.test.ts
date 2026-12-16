/**
 * Every command the registry offers, in every category, is classified: it
 * edits the document (and declares `edits`, so the registry gates it on a
 * read-only document), or it is on the list below, on purpose, as one that
 * leaves the document as it is. A new command fails here until someone decides
 * which it is.
 *
 * Built in, plus the sources that are always present: Format and Share. The
 * Integrations source depends on the workspace; its two actions are classified
 * in `src/services/integrationActions.test.ts`. Reserved entries document keys
 * the canvas handles itself (the tool keys, which the engine gates); they don't
 * run through the registry.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '../shapes/registerBuiltInShapes';
import '../ui/formatPalette';
import { getAllCommands, unregisterCommandSource } from './CommandRegistry';
import { registerShareActions } from '../services/shareActions';

/** What leaves the document as it is: selects, copies, moves the view or the focus, opens a panel, saves, exports or shares. */
const LEAVES_THE_DOCUMENT = [
  // Select and copy.
  'edit.selectAll', 'edit.clearSelection', 'edit.copy', 'edit.copyStyle', 'arrange.selectConnected',
  // The view, the pages and the focus.
  'view.zoomToFit', 'view.zoomTo100', 'page.next', 'page.prev',
  'view.focusCanvas', 'view.focusProse', 'view.nextRegion', 'view.previousRegion',
  'view.layers', 'view.properties', 'view.searchShapes', 'view.toggleNavigator', 'view.toggleWhiteboard',
  'view.commandPalette', 'view.cycleRelaxedFocus', 'view.docs', 'view.shortcuts', 'app.settings',
  'view.layoutMenu', 'view.layout.designer', 'view.layout.power', 'view.layout.relaxed', 'view.layout.technician',
  // Save (it refuses a read-only document itself, saying why), the document
  // list, version history (its Restore checks its own permission), export and
  // sharing (access, not content).
  'file.save', 'view.documents', 'file.versionHistory', 'file.exportPdf',
  'share.people', 'share.publish', 'share.downloadCopy',
];

beforeAll(() => registerShareActions());
afterAll(() => unregisterCommandSource('share'));

describe('every command is classified', () => {
  it('as an edit, or as leaving the document as it is: across every category', () => {
    const unclassified = getAllCommands()
      .filter((c) => !c.reserved && c.edits !== true && !LEAVES_THE_DOCUMENT.includes(c.id))
      .map((c) => `${c.category}: ${c.id}`);
    expect(unclassified).toEqual([]);
  });

  it('the list names commands that exist, and none of them edits', () => {
    const byId = new Map(getAllCommands().map((c) => [c.id, c]));
    for (const id of LEAVES_THE_DOCUMENT) {
      expect(byId.has(id), id).toBe(true);
      expect(byId.get(id)?.edits, id).toBeUndefined();
    }
  });

  it('sees the Format and Share sources, as well as the built-in commands', () => {
    const ids = getAllCommands().map((c) => c.id);
    expect(ids).toContain('format.bold');
    expect(ids).toContain('share.people');
    expect(ids).toContain('add.rectangle');
  });
});
