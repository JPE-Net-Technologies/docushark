/**
 * Documents in the command palette (quick open): every document but the open
 * one, by name. Six at most, so commands are never pushed off-screen.
 */

import { Cloud, FileText, HardDrive } from 'lucide-react';
import { Icon } from '../icons';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { openDocumentById } from '../../services/openDocument';
import type { DocumentRecord } from '../../types/DocumentRegistry';
import { matchName, registerResultSource, type PaletteResultItem } from './resultSources';

/** A relay-backed document is worth distinguishing from a local one at a glance. */
function documentIcon(record: DocumentRecord) {
  if (record.type === 'remote' || record.type === 'cached') return Cloud;
  return record.type === 'local' ? HardDrive : FileText;
}

export const DOCUMENT_RESULTS_ID = 'documents';

registerResultSource({
  id: DOCUMENT_RESULTS_ID,
  section: 'Documents',
  rank: 20,
  limit: 6,
  search: (query) => {
    const { entries, activeDocumentId } = useDocumentRegistry.getState();
    const results: PaletteResultItem[] = [];
    for (const [id, entry] of Object.entries(entries)) {
      // The open document is not somewhere you can go.
      if (id === activeDocumentId) continue;
      const record = entry.record;
      const match = matchName(query, record.name);
      if (!match) continue;
      results.push({
        id,
        label: record.name,
        icon: <Icon icon={documentIcon(record)} size={15} />,
        meta: record.type === 'local' ? 'Local' : 'Cloud',
        ...match,
        run: () => void openDocumentById(id),
      });
    }
    return results;
  },
});
