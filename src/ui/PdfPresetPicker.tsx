/**
 * The PDF export dialog's presets (DSK-245): report, paper and handout, the
 * one matching the settings marked, and "Custom" once they match none.
 */

import { PDF_PRESETS, type PdfPreset, type PdfPresetId } from './pdfExportPresets';

interface PdfPresetPickerProps {
  /** The preset the dialog's settings match, or null for a custom mix. */
  current: PdfPresetId | null;
  onApply: (preset: PdfPreset) => void;
}

export function PdfPresetPicker({ current, onApply }: PdfPresetPickerProps) {
  return (
    <div className="pdf-export-presets" role="group" aria-label="Presets">
      {PDF_PRESETS.map((preset) => (
        <button
          key={preset.id}
          type="button"
          className={`pdf-export-preset${current === preset.id ? ' active' : ''}`}
          aria-pressed={current === preset.id}
          aria-labelledby={`pdf-preset-${preset.id}-name`}
          aria-describedby={`pdf-preset-${preset.id}-description`}
          onClick={() => onApply(preset)}
        >
          <span id={`pdf-preset-${preset.id}-name`} className="pdf-export-preset-name">
            {preset.label}
          </span>
          <span id={`pdf-preset-${preset.id}-description`} className="pdf-export-preset-description">
            {preset.description}
          </span>
        </button>
      ))}
      {current === null && <span className="pdf-export-preset-custom">Custom</span>}
    </div>
  );
}
