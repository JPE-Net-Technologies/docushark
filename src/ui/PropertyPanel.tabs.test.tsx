/**
 * The side panel Properties and Layers share (DSK-26): Properties' frame hosts
 * the tab row and, on the Layers tab, the Layers list, keeping its width and
 * resize handle. Without tabs, the panel is as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ readOnly: false }));
vi.mock('../store/documentRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/documentRegistry')>()),
  useActiveDocReadOnly: () => h.readOnly,
}));

import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import type { RectangleShape } from '../shapes/Shape';
import '../shapes/Rectangle';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

const finger = { pointerType: 'touch', isPrimary: true, pointerId: 7, button: 0 };
const frame = () => document.querySelector('.property-panel') as HTMLElement;
const tab = (name: RegExp) => screen.getByRole('tab', { name });

beforeEach(() => {
  h.readOnly = false;
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  useUIPreferencesStore.getState().setDefaultLayout('power');
  useDocumentStore.getState().clear();
  act(() => useSessionStore.getState().clearSelection());
  useSessionStore.setState({ expandedLayerGroups: new Set(), layerListScroll: {} });
  for (const id of ['r1', 'r2']) useDocumentStore.getState().addShape(rect(id));
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe('without Layers beside it', () => {
  it('is the panel it was: no tabs, its own heading', () => {
    render(<PropertyPanel />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(frame().querySelector(':scope > .property-panel-header')?.textContent).toBe('Properties');
    expect(screen.queryByRole('button', { name: 'Browse layers' })).toBeNull();
  });
});

describe('with Layers beside it', () => {
  it('draws the tab row and, on the Layers tab, the list in its frame', () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    render(<PropertyPanel layersTab />);
    expect(tab(/^Layers/).getAttribute('aria-selected')).toBe('true');
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tab(/^Layers/).id);
    expect(panel.querySelector('.layer-panel--embedded')).not.toBeNull();
    expect(panel.querySelector('.property-panel-header')).toBeNull();
    // The frame keeps its width and resize handle on either tab.
    expect(frame().style.width).toBe('240px');
    expect(frame().querySelector(':scope > .property-panel-resize-handle')).not.toBeNull();
  });

  it('leaves the tab row to a flyout header that draws it', () => {
    render(<PropertyPanel layersTab tabRowInHeader />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('tabpanel')).toBeTruthy();
  });

  it('drops the duplicate heading when nothing is selected, and offers the layers instead', () => {
    render(<PropertyPanel layersTab />);
    expect(screen.getByRole('tabpanel').querySelector('.property-panel-header')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Browse layers' }));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
    expect(document.querySelector('.layer-panel--embedded')).not.toBeNull();
  });

  it('stays on the Layers tab when the selection changes', () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    render(<PropertyPanel layersTab />);
    act(() => useSessionStore.getState().select(['r2']));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
    expect(document.querySelector('.layer-panel--embedded')).not.toBeNull();
  });

  it('shows a row’s properties from its menu', async () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    render(<PropertyPanel layersTab />);
    fireEvent.contextMenu(document.querySelector('.layer-item[data-layer-id="r2"]')!);
    // The properties' pickers settle after mounting: let them, inside act.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show properties' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(tab(/^Properties/).getAttribute('aria-selected')).toBe('true');
    expect([...useSessionStore.getState().selectedIds]).toEqual(['r2']);
    expect(within(screen.getByRole('tabpanel')).getByText('Rectangle')).toBeTruthy();
  });

  it('resizes from the Layers tab, into the width Properties keeps', () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    render(<PropertyPanel layersTab />);
    const handle = frame().querySelector('.property-panel-resize-handle')!;
    fireEvent.pointerDown(handle, { ...finger, clientX: 600, clientY: 200 });
    fireEvent.pointerMove(document, { ...finger, clientX: 560, clientY: 200 });
    fireEvent.pointerUp(document, { ...finger, clientX: 560, clientY: 200 });
    expect(useUIPreferencesStore.getState().layout.modeOverrides.power.properties?.width).toBe(280);
  });

  it('greys out a view-only selection’s properties, but not the Layers list or the tabs', async () => {
    h.readOnly = true;
    act(() => useSessionStore.getState().select(['r1']));
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    render(<PropertyPanel layersTab />);
    const outOfReach = () => frame().querySelector('fieldset.property-panel-readonly') as HTMLFieldSetElement | null;
    expect(outOfReach()).toBeNull();
    // The properties' pickers settle after mounting: let them, inside act.
    await act(async () => {
      useUIPreferencesStore.getState().setSidePanelTab('properties');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(outOfReach()?.disabled).toBe(true);
    expect(within(screen.getByRole('tabpanel')).getByText('Rectangle').closest('fieldset')).toBe(outOfReach());
    expect(frame().style.pointerEvents).toBe('');
    expect(tab(/^Layers/).closest('fieldset')).toBeNull();
  });
});
