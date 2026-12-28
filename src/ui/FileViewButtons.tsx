/**
 * The other ways to show the open file, in its header: docked beside the work,
 * in a window that floats over it, or on the full screen. The choice holds for
 * the next file too.
 */

import { Maximize2, PanelRight, PictureInPicture2, type LucideIcon } from 'lucide-react';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { FileViewerMode } from './fileViewerMode';
import { Icon } from './icons';
import { useFileView } from './useFileView';

const WAYS: Record<FileViewerMode, { label: string; hint: string; icon: LucideIcon }> = {
  docked: { label: 'Dock', hint: 'Show the file beside your work', icon: PanelRight },
  floating: { label: 'Float', hint: 'Show the file in a window you can move', icon: PictureInPicture2 },
  modal: { label: 'Full screen', hint: 'Show the file on the full screen', icon: Maximize2 },
};

export function FileViewButtons() {
  const view = useFileView();
  const setMode = useUIPreferencesStore((s) => s.setFileViewerMode);
  // The full screen is all there is on a phone: nothing to choose.
  const others = view?.ways.filter((way) => way !== view.mode) ?? [];
  return (
    <>
      {others.map((way) => {
        const { label, hint, icon } = WAYS[way];
        return (
          <button key={way} type="button" className="file-viewer-action-btn" onClick={() => setMode(way)} title={hint} aria-label={label}>
            <Icon icon={icon} size={14} />
            <span className="file-viewer-action-label">{label}</span>
          </button>
        );
      })}
    </>
  );
}
