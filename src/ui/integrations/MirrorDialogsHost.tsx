/**
 * The mirrored pages' dialogs (JP-415, JP-475), mounted once in App (DSK-263):
 * the resource picker behind "New page from Notion…", and "Add subpages…" for
 * a mirrored page.
 *
 * They used to live in the writing tab bar, which every layout no longer has
 * in the same place, so they open by event wherever they're asked for: the
 * palette, Tools, the "+ Page" menu, a page's menu in the strip or the Pages
 * sidebar.
 */

import { useEffect, useState } from 'react';
import type { IntegrationProvider } from '../../api/webClient';
import { useIntegrationHubStore } from '../../store/integrationHubStore';
import {
  OPEN_INGEST_SUBPAGES,
  OPEN_MIRROR_PICKER,
  type OpenIngestSubpagesDetail,
  type OpenMirrorPickerDetail,
} from '../../services/integrationActions';
import { IngestSubpagesDialog } from './IngestSubpagesDialog';
import { MirrorResourcePicker } from './MirrorResourcePicker';

export function MirrorDialogsHost() {
  const hub = useIntegrationHubStore((s) => s.hub);
  const [pickerProvider, setPickerProvider] = useState<IntegrationProvider | null>(null);
  const [ingestPageId, setIngestPageId] = useState<string | null>(null);

  useEffect(() => {
    const open = (e: Event) => {
      const providerId = (e as CustomEvent<OpenMirrorPickerDetail>).detail?.provider;
      const match = hub?.providers.find((p) => p.id === providerId);
      if (match) setPickerProvider(match);
    };
    window.addEventListener(OPEN_MIRROR_PICKER, open);
    return () => window.removeEventListener(OPEN_MIRROR_PICKER, open);
  }, [hub]);

  useEffect(() => {
    const open = (e: Event) => {
      const pageId = (e as CustomEvent<OpenIngestSubpagesDetail>).detail?.pageId;
      if (pageId) setIngestPageId(pageId);
    };
    window.addEventListener(OPEN_INGEST_SUBPAGES, open);
    return () => window.removeEventListener(OPEN_INGEST_SUBPAGES, open);
  }, []);

  return (
    <>
      {pickerProvider && <MirrorResourcePicker provider={pickerProvider} onClose={() => setPickerProvider(null)} />}
      {ingestPageId && <IngestSubpagesDialog pageId={ingestPageId} onClose={() => setIngestPageId(null)} />}
    </>
  );
}
