/**
 * The panel menu (move, hide, pin) on a panel other panels share as tabs
 * (DSK-26): moving takes them all, so a right-click never splits them, and Hide
 * hides the tab that shows, by name.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PanelChromeMenu } from './PanelChromeMenu';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { resolvePanelState } from './modes';
import type { PanelId } from './types';

const state = (panel: PanelId) =>
  resolvePanelState('designer', panel, useUIPreferencesStore.getState().layout.modeOverrides.designer[panel]);

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  useUIPreferencesStore.getState().setDefaultLayout('designer');
});

afterEach(cleanup);

describe('a shared panel', () => {
  const shared = { members: ['properties', 'layers'] as const, active: 'layers' as const, activeLabel: 'Layers' };

  it('moves every panel it holds', () => {
    render(<PanelChromeMenu panelId="properties" x={0} y={0} onClose={() => {}} shared={shared} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to left' }));
    expect(state('properties').dock).toBe('left');
    expect(state('layers').dock).toBe('left');
  });

  it('hides the tab that shows, by name, and leaves the other', () => {
    render(<PanelChromeMenu panelId="properties" x={0} y={0} onClose={() => {}} shared={shared} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide Layers' }));
    expect(state('layers').visible).toBe(false);
    expect(state('properties').visible).toBe(true);
  });
});

it('moves and hides only its own panel otherwise', () => {
  render(<PanelChromeMenu panelId="properties" x={0} y={0} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move to left' }));
  expect(state('properties').dock).toBe('left');
  expect(state('layers').dock).toBe('right');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Hide' }));
  expect(state('properties').visible).toBe(false);
  expect(state('layers').visible).toBe(true);
});
