/**
 * The Properties panel on a read-only document. Select all still selects there
 * (reading needs it), so the panel can show a selection's properties: nothing in
 * it may change them, by the pointer or by the keyboard (Tab and F6 reach a
 * panel the pointer can't).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act, screen } from '@testing-library/react';
import '../shapes/Rectangle';
import { PropertyPanel } from './PropertyPanel';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { usePageStore } from '../store/pageStore';
import { useSessionStore } from '../store/sessionStore';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { dispatchKey } from '../engine/CommandRegistry';
import { closeDocument, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';
import type { Shape } from '../shapes/Shape';

const rect = (): Shape =>
  ({
    id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#123456', stroke: '#654321', strokeWidth: 3, cornerRadius: 1,
  }) as unknown as Shape;

const frame = () => document.querySelector('.property-panel') as HTMLElement;
const opacitySlider = () => document.querySelector('.property-quick-bar input[type="range"]') as HTMLInputElement;
const opacity = () => (useDocumentStore.getState().shapes['a'] as { opacity: number }).opacity;

/** The properties' own controls: not the tab row or the resize handle, which change no shape. */
function propertyControls(): HTMLElement[] {
  return [...frame().querySelectorAll<HTMLElement>('input, select, textarea, button')].filter(
    (control) => !control.closest('.property-panel-tab-bar, .property-panel-resize-handle'),
  );
}

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  usePageStore.getState().reset();
  useDocumentStore.getState().clear();
  useHistoryStore.setState({ pageHistory: {}, activePageId: null, isTracking: true });
  const page = usePageStore.getState().createPage('Page');
  usePageStore.getState().setActivePage(page);
  useHistoryStore.getState().setActivePage(page);
  useDocumentStore.getState().addShape(rect());
});

afterEach(() => {
  cleanup();
  closeDocument();
  act(() => useSessionStore.getState().clearSelection());
});

/** Select all as a viewer does: Mod+A, through the registry. */
function selectAll() {
  act(() => {
    dispatchKey(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true }), 'canvas');
  });
  expect(useSessionStore.getState().getSelectedIds()).toEqual(['a']);
}

describe.each(['view-only', 'moving-to-trash', 'not-here-yet'] as const)('a read-only document (%s), with a selection', (why) => {
  beforeEach(() => {
    openReadOnlyDocument(why);
    selectAll();
  });

  it('shows the properties with every control out of the keyboard’s reach', () => {
    render(<PropertyPanel />);
    const controls = propertyControls();
    expect(controls.length).toBeGreaterThan(5);
    expect(controls.filter((control) => !control.matches(':disabled')).map((c) => c.outerHTML.slice(0, 90))).toEqual([]);
    const slider = opacitySlider();
    slider.focus();
    expect(document.activeElement).not.toBe(slider);
  });

  it('a change that reaches a control anyway (one open before the switch) changes nothing', () => {
    render(<PropertyPanel />);
    fireEvent.change(opacitySlider(), { target: { value: '0.3' } });
    expect(opacity()).toBe(1);
    expect(useHistoryStore.getState().canUndo()).toBe(false);
  });

  it('keeps the tab row and the resize handle in reach: they change no shape', () => {
    render(<PropertyPanel layersTab />);
    expect(frame().style.pointerEvents).toBe('');
    const layers = screen.getByRole('tab', { name: /Layers/ });
    expect(layers.closest(':disabled, [style*="pointer-events"]')).toBeNull();
    fireEvent.click(layers);
    expect(useUIPreferencesStore.getState().sidePanelTab).toBe('layers');
  });
});

describe('an editable document (the same panel, for contrast)', () => {
  beforeEach(() => {
    openEditableDocument();
    selectAll();
  });

  it('every control is in reach, and edits', () => {
    render(<PropertyPanel />);
    expect(propertyControls().filter((control) => control.matches(':disabled')).length).toBeLessThan(3);
    const slider = opacitySlider();
    expect(slider.matches(':disabled')).toBe(false);
    slider.focus();
    expect(document.activeElement).toBe(slider);
    fireEvent.change(slider, { target: { value: '0.3' } });
    expect(opacity()).toBeCloseTo(0.3);
  });
});
