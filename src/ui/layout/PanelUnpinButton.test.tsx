/**
 * The unpin button (DSK-301): in Designer and Technician a panel flies out
 * until it's pinned, and pinned it docks. Its header then offers Unpin, which
 * puts it back. Before this, only the header's right-click menu could, which a
 * touch screen can't open. Real stores and panels.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PanelUnpinButton } from './PanelUnpinButton';
import type { LayoutMode, PanelId } from './types';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { useSessionStore } from '../../store/sessionStore';
import { PropertyPanel } from '../PropertyPanel';
import { LayerPanel } from '../LayerPanel';
import { useDocumentStore } from '../../store/documentStore';
import type { RectangleShape } from '../../shapes/Shape';
import '../../shapes/Rectangle';

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  };
}

const prefs = () => useUIPreferencesStore.getState();
const pinned = (mode: LayoutMode, panel: PanelId) => prefs().layout.modeOverrides[mode][panel]?.pinned ?? false;
const unpin = (name: string) => screen.queryByRole('button', { name: `Unpin ${name}` });

function pinIn(mode: LayoutMode, panel: PanelId) {
  act(() => {
    prefs().setDefaultLayout(mode);
    if (!pinned(mode, panel)) prefs().togglePinFor(mode, panel);
  });
}

beforeEach(() => {
  localStorage.clear();
  prefs().reset();
  useDocumentStore.getState().clear();
  useSessionStore.getState().clearSelection();
});

afterEach(cleanup);

describe('the unpin button', () => {
  it('shows on a panel pinned in a fly-out layout, and unpins it', () => {
    pinIn('technician', 'properties');
    render(<PanelUnpinButton panelId="properties" label="Properties" />);
    fireEvent.click(unpin('Properties')!);
    expect(pinned('technician', 'properties')).toBe(false);
    expect(unpin('Properties')).toBeNull();
  });

  it('unpins only in the layout showing', () => {
    pinIn('designer', 'properties');
    pinIn('technician', 'properties');
    render(<PanelUnpinButton panelId="properties" label="Properties" />);
    fireEvent.click(unpin('Properties')!);
    expect(pinned('technician', 'properties')).toBe(false);
    expect(pinned('designer', 'properties')).toBe(true);
  });

  it("isn't drawn on a panel that isn't pinned", () => {
    act(() => prefs().setDefaultLayout('technician'));
    render(<PanelUnpinButton panelId="properties" label="Properties" />);
    expect(unpin('Properties')).toBeNull();
  });

  it("isn't drawn outside the fly-out layouts, whatever an old override says", () => {
    // Relaxed and Power dock (or overlay) their panels themselves; pinning
    // means nothing there, though an old suggestion could write it (DSK-301).
    for (const mode of ['relaxed', 'power'] as const) {
      pinIn(mode, 'properties');
      const view = render(<PanelUnpinButton panelId="properties" label="Properties" />);
      expect(unpin('Properties')).toBeNull();
      view.unmount();
    }
  });
});

describe('where it shows', () => {
  it('ends the docked tab row of Properties and Layers', () => {
    pinIn('technician', 'properties');
    render(<PropertyPanel layersTab />);
    const button = unpin('Properties and Layers')!;
    expect(button).not.toBeNull();
    // Beside the tabs, not among them: a tab list holds only tabs.
    expect(button.closest('[role="tablist"]')).toBeNull();
    expect(button.closest('.property-panel-tab-bar')).not.toBeNull();
  });

  it("ends Properties' own header when Layers isn't a tab", () => {
    pinIn('technician', 'properties');
    render(<PropertyPanel />);
    expect(unpin('Properties')!.closest('.property-panel-header')).not.toBeNull();
  });

  it('shows once, with a shape selected too', () => {
    pinIn('technician', 'properties');
    useDocumentStore.getState().addShape(rect('r1'));
    act(() => useSessionStore.getState().select(['r1']));
    // With tabs, the selection's own header (the shape's name) leaves Unpin to the tab row.
    const tabbed = render(<PropertyPanel layersTab />);
    expect(screen.getAllByRole('button', { name: /^Unpin/ }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Unpin Properties and Layers',
    ]);
    tabbed.unmount();
    // Without tabs, that header is the panel's only one, and ends with it.
    render(<PropertyPanel />);
    const only = screen.getAllByRole('button', { name: /^Unpin/ });
    expect(only.map((b) => b.getAttribute('aria-label'))).toEqual(['Unpin Properties']);
    expect(only[0]!.closest('.property-panel-header')?.textContent).toContain('Rectangle');
  });

  it("ends Layers' heading when it's docked on its own, with shapes or without", () => {
    pinIn('designer', 'layers');
    const empty = render(<LayerPanel embedded heading />);
    expect(unpin('Layers')!.closest('.layer-panel-header')?.textContent).toBe('Layers');
    empty.unmount();
    useDocumentStore.getState().addShape(rect('r1'));
    render(<LayerPanel embedded heading />);
    expect(unpin('Layers')!.closest('.layer-panel-header')?.textContent).toBe('Layers (1)');
  });

  it('is absent while the panel is a fly-out', () => {
    act(() => prefs().setDefaultLayout('technician'));
    render(<PropertyPanel layersTab tabRowInHeader />);
    expect(screen.queryByRole('button', { name: /^Unpin/ })).toBeNull();
  });
});
