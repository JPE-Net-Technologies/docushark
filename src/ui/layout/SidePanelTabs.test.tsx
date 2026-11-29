/**
 * The tab row of the side panel Properties and Layers share (DSK-26): an ARIA
 * tablist with one tab stop, arrow keys and Home/End, a count on Layers, and
 * the choice remembered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import { SharedPanelTabs, SidePanelTabs, SIDE_PANEL_TABPANEL_ID, usePropertiesRequestShowsTab } from './SidePanelTabs';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { useDocumentStore } from '../../store/documentStore';
import type { RectangleShape } from '../../shapes/Shape';
import '../../shapes/Rectangle';

const tabs = [
  { id: 'properties' as const, label: 'Properties' },
  { id: 'layers' as const, label: 'Layers', badge: 24 },
];

function rect(id: string): RectangleShape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#fff', stroke: '#000', strokeWidth: 1, cornerRadius: 0,
  };
}

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  useDocumentStore.getState().clear();
});

afterEach(cleanup);

describe('SidePanelTabs', () => {
  it('names each tab, counts the layers, and gives the active tab the only tab stop', () => {
    render(<SidePanelTabs tabs={tabs} active="properties" onSelect={() => {}} />);
    const list = screen.getByRole('tablist', { name: 'Side panel' });
    expect(list).toBeTruthy();
    const properties = screen.getByRole('tab', { name: 'Properties' });
    const layers = screen.getByRole('tab', { name: 'Layers 24' });
    expect(properties.getAttribute('aria-selected')).toBe('true');
    expect(properties.tabIndex).toBe(0);
    expect(properties.getAttribute('aria-controls')).toBe(SIDE_PANEL_TABPANEL_ID);
    expect(layers.getAttribute('aria-selected')).toBe('false');
    expect(layers.tabIndex).toBe(-1);
    // Only the shown tab's content is mounted, so only it names a panel.
    expect(layers.getAttribute('aria-controls')).toBeNull();
  });

  it('shows no count when there is nothing to count', () => {
    render(<SidePanelTabs tabs={[tabs[0]!, { ...tabs[1]!, badge: 0 }]} active="layers" onSelect={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Layers' })).toBeTruthy();
    expect(document.querySelector('.side-panel-tab-badge')).toBeNull();
  });

  it('picks a tab by click, and by arrow keys, Home and End, moving focus with it', () => {
    const onSelect = vi.fn();
    const view = render(<SidePanelTabs tabs={tabs} active="properties" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Layers 24' }));
    expect(onSelect).toHaveBeenLastCalledWith('layers');

    const properties = screen.getByRole('tab', { name: 'Properties' });
    properties.focus();
    fireEvent.keyDown(properties, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('layers');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Layers 24' }));
    // Wraps around from the first tab.
    fireEvent.keyDown(properties, { key: 'ArrowLeft' });
    expect(onSelect).toHaveBeenLastCalledWith('layers');

    view.rerender(<SidePanelTabs tabs={tabs} active="layers" onSelect={onSelect} />);
    const layers = screen.getByRole('tab', { name: 'Layers 24' });
    fireEvent.keyDown(layers, { key: 'Home' });
    expect(onSelect).toHaveBeenLastCalledWith('properties');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Properties' }));
    fireEvent.keyDown(layers, { key: 'End' });
    expect(onSelect).toHaveBeenLastCalledWith('layers');
    const calls = onSelect.mock.calls.length;
    fireEvent.keyDown(layers, { key: 'a' });
    expect(onSelect).toHaveBeenCalledTimes(calls);
  });
});

describe('SharedPanelTabs', () => {
  it('remembers the chosen tab and counts the page’s top-level layers', () => {
    act(() => {
      for (const id of ['a', 'b', 'c']) useDocumentStore.getState().addShape(rect(id));
    });
    render(<SharedPanelTabs />);
    expect(screen.getByRole('tab', { name: 'Properties' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Layers 3' }));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
    expect(screen.getByRole('tab', { name: 'Layers 3' }).getAttribute('aria-selected')).toBe('true');
    // Persisted with the other per-device preferences.
    const saved = JSON.parse(localStorage.getItem('docushark-ui-preferences') ?? '{}');
    expect(saved.state?.sidePanelTab).toBe('layers');
  });
});

describe('usePropertiesRequestShowsTab', () => {
  it('shows the Properties tab when More asks for the properties', () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    act(() => useSessionStore.getState().setPropertiesRequested(false));
    renderHook(() => usePropertiesRequestShowsTab(true));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
    act(() => useSessionStore.getState().setPropertiesRequested(true));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('properties');
  });

  it('picks Properties as More is pressed, not again later', () => {
    act(() => useSessionStore.getState().setPropertiesRequested(false));
    const { rerender } = renderHook(({ tab }) => usePropertiesRequestShowsTab(tab), { initialProps: { tab: true } });
    act(() => useSessionStore.getState().setPropertiesRequested(true));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('properties');
    // The user picks Layers; the request stays on until dismissed.
    act(() => useUIPreferencesStore.getState().setSidePanelTab('layers'));
    rerender({ tab: false });
    rerender({ tab: true });
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
  });

  it('leaves the tab alone while Layers has a panel of its own', () => {
    useUIPreferencesStore.getState().setSidePanelTab('layers');
    act(() => useSessionStore.getState().setPropertiesRequested(false));
    renderHook(() => usePropertiesRequestShowsTab(false));
    act(() => useSessionStore.getState().setPropertiesRequested(true));
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
  });
});
