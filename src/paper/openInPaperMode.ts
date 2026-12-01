/**
 * See a page setup as the PDF's pages (DSK-245): the export dialog's "See in
 * Paper Mode". The setup becomes the document's, which Paper Mode lays out
 * with, and Paper Mode turns on.
 */

import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { setPageSetup, type PageSetup } from './pageSetup';

export function openInPaperMode(setup: PageSetup): void {
  setPageSetup(setup);
  useUIPreferencesStore.getState().setPaperMode(true);
}
