/**
 * The export dialog's presets (DSK-245), rendered: a preset sets the
 * dialog's controls, a change makes it Custom, and the rest of the settings
 * are folded under Advanced options.
 */
import { it, expect, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { PDFExportDialog } from './PDFExportDialog';

afterEach(cleanup);

function marginValues(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll<HTMLInputElement>('.pdf-export-margins input[type="number"]')).map((i) =>
    Number(i.value),
  );
}

function checkbox(container: HTMLElement, label: RegExp): HTMLInputElement {
  const found = Array.from(container.querySelectorAll('label.pdf-export-checkbox')).find((l) => label.test(l.textContent ?? ''));
  return found!.querySelector('input')!;
}

it('opens on Report, the defaults', () => {
  const { getByRole } = render(<PDFExportDialog isOpen onClose={() => {}} />);
  expect(getByRole('button', { name: /Report/ }).getAttribute('aria-pressed')).toBe('true');
});

it('a preset sets the margins, the furniture and the quality, and a change makes it Custom', () => {
  const { container, getByRole, queryByText } = render(<PDFExportDialog isOpen onClose={() => {}} />);

  fireEvent.click(getByRole('button', { name: /Handout/ }));
  expect(getByRole('button', { name: /Handout/ }).getAttribute('aria-pressed')).toBe('true');
  expect(marginValues(container)).toEqual([12, 12, 12, 12]);
  expect(checkbox(container, /Show Page Numbers/).checked).toBe(false);
  expect(checkbox(container, /Table of Contents/).checked).toBe(false);
  expect(checkbox(container, /PDF Outline/).checked).toBe(false);

  fireEvent.click(getByRole('button', { name: /Report/ }));
  expect(marginValues(container)).toEqual([20, 20, 20, 20]);
  expect(checkbox(container, /Show Page Numbers/).checked).toBe(true);
  expect(checkbox(container, /Table of Contents/).checked).toBe(true);
  expect(queryByText('Custom')).toBeNull();

  // Any change away from the preset makes the mix custom.
  fireEvent.click(checkbox(container, /Table of Contents/));
  expect(queryByText('Custom')).not.toBeNull();
  expect(getByRole('button', { name: /Report/ }).getAttribute('aria-pressed')).toBe('false');
});

it('folds the layout, cover and diagram settings under Advanced options', () => {
  const { container } = render(<PDFExportDialog isOpen onClose={() => {}} />);
  const advanced = container.querySelector('details.pdf-export-advanced')!;
  expect(advanced.hasAttribute('open')).toBe(false);
  expect(advanced.textContent).toContain('Margins');
  expect(advanced.textContent).toContain('Cover Page');
  expect(advanced.textContent).toContain('Embed Diagram');
});
