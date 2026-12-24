/**
 * DockedFileViewer: the open file in a pane of the main row, so it can be read
 * beside the writing or the diagram it belongs to. App says where it goes
 * (`filePanePlacement`); the canvas it stands in for stays mounted, hidden.
 *
 * It isn't a dialog: opening a file leaves the keyboard where it was, F6
 * reaches the pane as it does the others, and Escape closes it only from
 * inside. The keyboard then goes back to where the file was opened from.
 */

import { useRef, type KeyboardEvent } from 'react';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { FileDescriptor } from './fileDescriptor';
import { FileViewButtons } from './FileViewButtons';
import { FileViewerContent } from './FileViewerContent';
import { roomInRow } from './layout/DockedPanel';
import { SplitHandle } from './layout/RelaxedSplitHandle';
import { useReturnFocus } from './layout/useReturnFocus';
import './DockedFileViewer.css';

/** Narrower than this, a page can't be read and the buttons don't fit. */
const MIN_WIDTH = 320;

interface DockedFileViewerProps {
  file: FileDescriptor;
  /** It takes the room the other panes leave, as the canvas it stands in for did: a side panel's own handle resizes it. */
  fills: boolean;
}

export function DockedFileViewer({ file, fills }: DockedFileViewerProps) {
  const close = useSessionStore((s) => s.closeFileViewer);
  // Null until it's been resized: half the room (CSS).
  const width = useUIPreferencesStore((s) => s.filePaneWidth);
  const setWidth = useUIPreferencesStore((s) => s.setFilePaneWidth);
  const paneRef = useRef<HTMLElement>(null);
  useReturnFocus(true);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  };

  return (
    <>
      {!fills && (
        <SplitHandle
          width={width}
          onWidth={setWidth}
          min={MIN_WIDTH}
          max={() => Math.max(MIN_WIDTH, paneRef.current ? roomInRow(paneRef.current) : Infinity)}
          label="Resize the file"
        />
      )}
      <section
        ref={paneRef}
        className="file-pane"
        data-focus-region="file"
        aria-label={`File: ${file.label || file.fileName}`}
        style={!fills && width !== null ? { flex: `0 0 ${width}px` } : undefined}
        onKeyDown={onKeyDown}
      >
        <FileViewerContent descriptor={file} onClose={close} headerExtras={<FileViewButtons />} />
      </section>
    </>
  );
}
