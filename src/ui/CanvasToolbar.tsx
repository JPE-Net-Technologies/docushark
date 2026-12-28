/**
 * CanvasToolbar — the canvas-editing toolbar, rendered inside the canvas region
 * (not the app-wide top bar). Holds the drawing tools, shape/custom pickers,
 * file import, rebuild-connectors and undo/redo. The diagram pages' tabs are in
 * the page strip under the top bar (DSK-263).
 *
 * Living inside the canvas region means it hides with the canvas in Relaxed
 * `write` focus (no app-wide leak) and `flex-wrap`s downward in the narrow
 * Relaxed `split` pane instead of overflowing horizontally.
 */

import { commandShortcut } from '../engine/CommandRegistry';
import {
  MousePointer2,
  Hand,
  Square,
  Circle,
  Slash,
  PenLine,
  Spline,
  Type,
  RefreshCw,
  Undo2,
  Redo2,
  Sticker,
  type LucideIcon,
} from 'lucide-react';
import { useSessionStore, type ToolType } from '../store/sessionStore';
import { useHistoryStore } from '../store/historyStore';
import { readOnlyExplanation, readOnlyLabel, useActiveDocReadOnlyReason } from '../store/documentRegistry';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { createIconShapeAtCenter } from '../engine/CommandRegistry';
import { ShapePicker } from './ShapePicker';
import { IconPicker } from './IconPicker';
import { FileImportButton } from './FileImportButton';
import { ConnectorStyleMenu } from './ConnectorStyleMenu';
import type { ImportContext } from '../services/FileImportService';
import { ICON } from './icons';
import { ToolbarGroup } from './ToolbarGroup';
import './CanvasToolbar.css';
import { focusCanvas } from './layout/focusRegions';
import { tip } from './TooltipLayer';
import { rebuildLabel, useStaleConnectorCount } from './useStaleConnectorCount';

/**
 * After a pointer click on one of the toolbar's buttons, give keyboard focus
 * back to the canvas (DSK-214): the canvas hears its shortcuts (V, Delete, the
 * arrows) only while it has focus, and a click left focus on the button, so
 * picking a tool silenced them. Keyboard activation (`detail` 0) keeps focus on
 * the button, and a button that opens a menu or picker keeps it for that.
 */
export function returnFocusToCanvas(event: React.MouseEvent): void {
  if (event.detail === 0) return;
  const button = (event.target as Element).closest('button');
  if (!button || button.hasAttribute('aria-haspopup')) return;
  focusCanvas();
}

/** Tool definition. */
interface ToolDef {
  type: ToolType;
  name: string;
  Icon: LucideIcon;
  shortcut: string;
}

/** Available drawing tools. */
const TOOLS: ToolDef[] = [
  { type: 'select', name: 'Select', Icon: MousePointer2, shortcut: 'V' },
  { type: 'pan', name: 'Pan', Icon: Hand, shortcut: 'H' },
  { type: 'rectangle', name: 'Rectangle', Icon: Square, shortcut: 'R' },
  { type: 'ellipse', name: 'Ellipse', Icon: Circle, shortcut: 'O' },
  { type: 'line', name: 'Line', Icon: Slash, shortcut: 'L' },
  { type: 'pen', name: 'Pen', Icon: PenLine, shortcut: 'P' },
  { type: 'connector', name: 'Connector', Icon: Spline, shortcut: 'C' },
  { type: 'text', name: 'Text', Icon: Type, shortcut: 'T' },
];

/** Compact tool button; its name and shortcut show in the toolbar tooltip (DSK-217). */
function ToolButton({
  tool,
  isActive,
  onClick,
}: {
  tool: ToolDef;
  isActive: boolean;
  onClick: () => void;
}) {
  return (
    <div className="tool-button-wrapper">
      <button
        className={`tool-button ${isActive ? 'active' : ''}`}
        onClick={onClick}
        {...tip(tool.name, tool.shortcut)}
        aria-label={`${tool.name} (${tool.shortcut})`}
      >
        <tool.Icon size={ICON.size} strokeWidth={ICON.strokeWidth} />
      </button>
    </div>
  );
}

interface CanvasToolbarProps {
  onRebuildConnectors?: () => void;
  getImportContext?: () => ImportContext | null;
}

export function CanvasToolbar({ onRebuildConnectors, getImportContext }: CanvasToolbarProps) {
  const staleConnectors = useStaleConnectorCount();
  const activeTool = useSessionStore((state) => state.activeTool);
  const setActiveTool = useSessionStore((state) => state.setActiveTool);
  // JP-370: on a view-only doc the canvas is pan-only — hide the editing tools
  // (drawing, shapes, insert, history) entirely and show a "View only" marker.
  // The relay drops a viewer's writes regardless; this removes the dead UI. The
  // same for any other reason the document can't be edited, in its own words.
  const readOnlyReason = useActiveDocReadOnlyReason();

  // Subscribe to history state for undo/redo button updates
  const pageHistory = useHistoryStore((state) => state.pageHistory);
  const activeHistoryPage = useHistoryStore((state) => state.activePageId);
  const canUndo = useHistoryStore((state) => state.canUndo);
  const canRedo = useHistoryStore((state) => state.canRedo);
  const undo = useHistoryStore((state) => state.undo);
  const redo = useHistoryStore((state) => state.redo);
  const getUndoDescription = useHistoryStore((state) => state.getUndoDescription);
  const getRedoDescription = useHistoryStore((state) => state.getRedoDescription);

  // JP-402: undo/redo now work in a collab session too — backed by a per-user
  // CRDT UndoManager (not snapshot history, which would diverge, JP-178). In collab
  // availability comes from the reactive `canUndoCanvas`/`canRedoCanvas` mirror;
  // subscribe so the buttons react to edits, undo/redo, and page switches.
  const collabActive = useCollaborationStore((state) => state.isActive);
  const canUndoCanvas = useCollaborationStore((state) => state.canUndoCanvas);
  const canRedoCanvas = useCollaborationStore((state) => state.canRedoCanvas);

  // Derive descriptions reactively (pageHistory triggers re-render)
  const _ph = pageHistory; const _ap = activeHistoryPage; // ensure subscription
  void _ph; void _ap;
  const undoDesc = getUndoDescription();
  const redoDesc = getRedoDescription();
  // In collab, undo/redo act on this user's own changes; descriptions come from the
  // snapshot history, which is inactive there, so use a plain label.
  const undoEnabled = collabActive ? canUndoCanvas : canUndo();
  const redoEnabled = collabActive ? canRedoCanvas : canRedo();
  const undoTitle = collabActive ? 'Undo your last change' : undoDesc ? `Undo: ${undoDesc}` : 'Undo';
  const redoTitle = collabActive ? 'Redo your last change' : redoDesc ? `Redo: ${redoDesc}` : 'Redo';

  if (readOnlyReason !== null) {
    const label = readOnlyLabel(readOnlyReason);
    const why = {
      'view-only': 'You have view-only access to this document.',
      'moving-to-trash': 'This document is moving to Trash.',
      'not-here-yet': readOnlyExplanation('not-here-yet'),
      'content-lost': readOnlyExplanation('content-lost'),
    }[readOnlyReason];
    return (
      <div className="canvas-toolbar" onClick={returnFocusToCanvas}>
        <ToolbarGroup label="Access">
          <span className="canvas-toolbar-viewonly" {...tip(label, undefined, why)}>
            {readOnlyReason === 'moving-to-trash' ? `${label}…` : label}
          </span>
        </ToolbarGroup>
      </div>
    );
  }

  return (
    <div className="canvas-toolbar" onClick={returnFocusToCanvas}>
      <ToolbarGroup label="Drawing tools" className="tool-buttons">
        {TOOLS.map((tool) =>
          tool.type === 'connector' ? (
            // The connector tool carries a sidecar dropdown to pick its draw
            // style (routing / type / ERD preset), remembered as last-used.
            <div key={tool.type} className="tool-with-sidecar">
              <ToolButton
                tool={tool}
                isActive={activeTool === tool.type}
                onClick={() => setActiveTool(tool.type)}
              />
              <ConnectorStyleMenu />
            </div>
          ) : (
            <ToolButton
              key={tool.type}
              tool={tool}
              isActive={activeTool === tool.type}
              onClick={() => setActiveTool(tool.type)}
            />
          )
        )}
      </ToolbarGroup>

      <ToolbarGroup label="Shapes">
        <ShapePicker />
        <IconPicker
          variant="button"
          value={undefined}
          buttonTitle="Insert icon shape"
          buttonContent={<Sticker size={ICON.size} strokeWidth={ICON.strokeWidth} />}
          onChange={(iconId) => {
            if (iconId) createIconShapeAtCenter(iconId);
          }}
        />
      </ToolbarGroup>

      {(getImportContext || onRebuildConnectors) && (
        <ToolbarGroup label="Insert">
          {getImportContext && <FileImportButton getImportContext={getImportContext} />}
          {onRebuildConnectors && (
            <button
              className="toolbar-rebuild-btn"
              onClick={onRebuildConnectors}
              {...tip(rebuildLabel(staleConnectors))}
              aria-label={rebuildLabel(staleConnectors)}
            >
              <RefreshCw size={ICON.size} strokeWidth={ICON.strokeWidth} />
              {staleConnectors > 0 && <span className="toolbar-rebuild-badge" aria-hidden="true" />}
            </button>
          )}
        </ToolbarGroup>
      )}

      <ToolbarGroup label="History">
        <button
          className="toolbar-action-btn"
          onClick={undo}
          disabled={!undoEnabled}
          {...tip(undoTitle, commandShortcut('edit.undo'))}
          aria-label={undoTitle}
        >
          <Undo2 size={ICON.size} strokeWidth={ICON.strokeWidth} />
        </button>
        <button
          className="toolbar-action-btn"
          onClick={redo}
          disabled={!redoEnabled}
          {...tip(redoTitle, commandShortcut('edit.redo'))}
          aria-label={redoTitle}
        >
          <Redo2 size={ICON.size} strokeWidth={ICON.strokeWidth} />
        </button>
      </ToolbarGroup>
    </div>
  );
}

export default CanvasToolbar;
