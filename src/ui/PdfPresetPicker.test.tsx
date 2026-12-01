import { it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { PdfPresetPicker } from './PdfPresetPicker';
import { PDF_PRESETS } from './pdfExportPresets';
import { openInPaperMode } from '../paper/openInPaperMode';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { PAGE_SETTING, resolvePageSetup } from '../paper/pageSetup';

afterEach(cleanup);

it('applies the preset clicked (DSK-245)', () => {
  const onApply = vi.fn();
  const { getByRole } = render(<PdfPresetPicker current={null} onApply={onApply} />);
  fireEvent.click(getByRole('button', { name: /Paper/ }));
  expect(onApply).toHaveBeenCalledWith(PDF_PRESETS.find((p) => p.id === 'paper'));
});

it('marks the preset the settings match, and says Custom when they match none', () => {
  const { getByRole, queryByText, rerender } = render(<PdfPresetPicker current="report" onApply={() => {}} />);
  expect(getByRole('button', { name: /Report/ }).getAttribute('aria-pressed')).toBe('true');
  expect(getByRole('button', { name: /Handout/ }).getAttribute('aria-pressed')).toBe('false');
  expect(queryByText('Custom')).toBeNull();
  rerender(<PdfPresetPicker current={null} onApply={() => {}} />);
  expect(queryByText('Custom')).not.toBeNull();
});

it('"See in Paper Mode" makes the setup the document\'s and turns Paper Mode on', () => {
  useUIPreferencesStore.getState().setPaperMode(false);
  const setup = { size: 'letter', orientation: 'landscape', margins: { top: 12, right: 12, bottom: 12, left: 12 } } as const;
  openInPaperMode(setup);
  expect(useUIPreferencesStore.getState().paperMode).toBe(true);
  expect(resolvePageSetup(useDocumentSettingsStore.getState().settings[PAGE_SETTING], null)).toEqual(setup);
});

it('names each preset by its name and describes it by its line', () => {
  const { getByRole } = render(<PdfPresetPicker current={null} onApply={() => {}} />);
  const paper = getByRole('button', { name: 'Paper' });
  expect(paper.getAttribute('aria-describedby')).toBe('pdf-preset-paper-description');
  expect(document.getElementById('pdf-preset-paper-description')?.textContent).toMatch(/Wide margins/);
});
