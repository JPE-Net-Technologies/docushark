/**
 * Export dialog for PNG and SVG export options.
 */

import { useState, useCallback } from 'react';
import { useBackdropDismiss } from './components/useBackdropDismiss';
import { equationsReady, exportToPng, exportToSvg, imagesForDrawing, getExportBounds, ExportOptions, ExportData } from '../utils/exportUtils';
import { downloadBlob, downloadSvg } from '../utils/downloadUtils';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import './ExportDialog.css';
import { RichSelect, type RichSelectItem } from './components/RichSelect';

const SCALE_ITEMS: RichSelectItem<string>[] = [
  { value: '1', label: '1x (Standard)' },
  { value: '2', label: '2x (High DPI)' },
  { value: '3', label: '3x (Retina)' },
];

export interface ExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  scope: 'all' | 'selection';
  defaultFilename?: string;
}

export function ExportDialog({ isOpen, onClose, scope, defaultFilename = 'diagram' }: ExportDialogProps) {
  const [format, setFormat] = useState<'png' | 'svg'>('png');
  const [scale, setScale] = useState(2);
  const [background, setBackground] = useState<string | null>('#ffffff');
  const [useTransparent, setUseTransparent] = useState(false);
  const [autoInk, setAutoInk] = useState<'auto' | 'black' | 'white'>('auto');
  const [padding, setPadding] = useState(20);
  const [filename, setFilename] = useState(defaultFilename);
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const shapes = useDocumentStore((s) => s.shapes);
  const shapeOrder = useDocumentStore((s) => s.shapeOrder);
  const selectedIds = useSessionStore((s) => s.selectedIds);

  const handleExport = useCallback(async () => {
    setError(null);
    setIsExporting(true);

    try {
      const data: ExportData = {
        shapes,
        shapeOrder,
        selectedIds: Array.from(selectedIds),
      };

      // Check if there are shapes to export
      const bounds = getExportBounds(data, scope);
      if (!bounds) {
        setError('No visible shapes to export');
        setIsExporting(false);
        return;
      }

      const options: ExportOptions = {
        format,
        scope,
        scale,
        background: useTransparent ? null : background,
        padding,
        filename,
        autoInk,
      };

      const exportFilename = `${filename}.${format}`;

      if (format === 'png') {
        const blob = await exportToPng(data, options);
        downloadBlob(blob, exportFilename);
      } else {
        await equationsReady(data, options);
        await imagesForDrawing(data, options, bounds);
        const svgString = exportToSvg(data, options);
        downloadSvg(svgString, exportFilename);
      }

      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setIsExporting(false);
    }
  }, [shapes, shapeOrder, selectedIds, scope, format, scale, background, useTransparent, autoInk, padding, filename, onClose]);

  // A press that only dismisses an open list keeps the settings (DSK-93).
  const backdrop = useBackdropDismiss(onClose);

  if (!isOpen) return null;

  return (
    <div className="export-dialog-overlay" {...backdrop}>
      <div className="export-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="export-dialog-header">
          <h2>Export {scope === 'selection' ? 'Selection' : 'Canvas'}</h2>
          <button className="export-dialog-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="export-dialog-content">
          {/* Format selection */}
          <div className="export-option">
            <label className="export-label">Format</label>
            <div className="export-format-toggle">
              <button
                className={`export-format-btn ${format === 'png' ? 'active' : ''}`}
                onClick={() => setFormat('png')}
              >
                PNG
              </button>
              <button
                className={`export-format-btn ${format === 'svg' ? 'active' : ''}`}
                onClick={() => setFormat('svg')}
              >
                SVG
              </button>
            </div>
          </div>

          {/* Scale (PNG only) */}
          {format === 'png' && (
            <div className="export-option">
              <label className="export-label">Scale</label>
              <RichSelect
                className="export-select"
                label="Scale"
                value={String(scale)}
                items={SCALE_ITEMS}
                onChange={(next) => setScale(Number(next))}
              />
            </div>
          )}

          {/* Background */}
          <div className="export-option">
            <label className="export-label">Background</label>
            <div className="export-background-options">
              <label className="export-checkbox-label">
                <input
                  type="checkbox"
                  checked={useTransparent}
                  onChange={(e) => setUseTransparent(e.target.checked)}
                />
                Transparent
              </label>
              {!useTransparent && (
                <input
                  type="color"
                  className="export-color"
                  value={background || '#ffffff'}
                  onChange={(e) => setBackground(e.target.value)}
                />
              )}
            </div>
          </div>

          {/* Automatic-color ink */}
          <div className="export-option">
            <label className="export-label">Automatic color</label>
            <div className="export-format-toggle">
              {(['auto', 'black', 'white'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`export-format-btn ${autoInk === mode ? 'active' : ''}`}
                  onClick={() => setAutoInk(mode)}
                >
                  {mode === 'auto' ? 'Auto' : mode === 'black' ? 'Black' : 'White'}
                </button>
              ))}
            </div>
            <p className="export-hint">
              {autoInk === 'auto'
                ? useTransparent
                  ? 'Shapes set to “Automatic” use black ink (transparent has no surface to contrast). Pick White if exporting onto a dark surface.'
                  : 'Shapes set to “Automatic” adapt to the background — dark ink on light, light on dark.'
                : `Shapes set to “Automatic” are forced to ${autoInk} ink.`}
            </p>
          </div>

          {/* Padding */}
          <div className="export-option">
            <label className="export-label">Padding</label>
            <div className="export-input-group">
              <input
                type="number"
                className="export-number"
                value={padding}
                min={0}
                max={100}
                onChange={(e) => setPadding(Math.max(0, Math.min(100, Number(e.target.value))))}
              />
              <span className="export-unit">px</span>
            </div>
          </div>

          {/* Filename */}
          <div className="export-option">
            <label className="export-label">Filename</label>
            <div className="export-filename-group">
              <input
                type="text"
                className="export-text"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                placeholder="diagram"
              />
              <span className="export-extension">.{format}</span>
            </div>
          </div>

          {/* Error message */}
          {error && <div className="export-error">{error}</div>}
        </div>

        <div className="export-dialog-footer">
          <button className="export-btn export-btn-cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            className="export-btn export-btn-primary"
            onClick={handleExport}
            disabled={isExporting || !filename.trim()}
          >
            {isExporting ? 'Exporting...' : 'Export'}
          </button>
        </div>
      </div>
    </div>
  );
}
