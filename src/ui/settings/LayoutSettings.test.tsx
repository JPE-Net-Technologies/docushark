/**
 * Settings → Layout says where Layers shares Properties' panel (DSK-26): there
 * it's a tab, pinned with Properties, so its own Pinned box is off.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { LayoutSettings } from './LayoutSettings';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
});

afterEach(cleanup);

/** The Layers row of a layout's table. */
function layersRow(layout: string): HTMLElement {
  const section = screen.getByRole('heading', { name: layout }).closest('section') as HTMLElement;
  return within(section).getByText('Layers').closest('tr') as HTMLElement;
}

it('marks Layers as a tab beside Properties where both dock on one side, and disables its own pin', () => {
  render(<LayoutSettings />);
  const row = layersRow('Designer');
  expect(within(row).getByText('A tab beside Properties')).toBeTruthy();
  const pin = within(row).getAllByRole('checkbox')[1] as HTMLInputElement;
  expect(pin.disabled).toBe(true);
  // Relaxed keeps Layers off, and floating when on.
  expect(within(layersRow('Relaxed')).queryByText('A tab beside Properties')).toBeNull();
});

it('drops the note once Layers docks on the other side', () => {
  render(<LayoutSettings />);
  act(() => useUIPreferencesStore.getState().setPanelDockFor('designer', 'layers', 'left'));
  const row = layersRow('Designer');
  expect(within(row).queryByText('A tab beside Properties')).toBeNull();
  expect((within(row).getAllByRole('checkbox')[1] as HTMLInputElement).disabled).toBe(false);
});
