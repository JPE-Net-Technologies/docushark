/**
 * The fly-out pin suggestion (DSK-40): a fly-out opened by hand (its rail
 * clicked, not hovered) or resized twice in a session, in one layout, suggests
 * pinning it there. "Pin it" pins it; dismissed, it never asks again for that
 * panel. Real stores and panel.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FlyoutPanel } from '../layout/FlyoutPanel';
import type { LayoutMode, PanelId } from '../layout/types';
import { useHintStore } from '../../store/hintStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { useSessionStore } from '../../store/sessionStore';
import { HintToast } from './HintToast';
import { PropertyPanel } from '../PropertyPanel';
import { noteFlyoutUse, pinHintId, resetFlyoutUses, useNoteFlyoutUse } from './flyoutUse';

const hints = () => useHintStore.getState();
const pinned = (mode: LayoutMode, panel: PanelId) =>
  useUIPreferencesStore.getState().layout.modeOverrides[mode][panel]?.pinned ?? false;

/** Stands in for the Properties panel's resize handle. */
function Resizer() {
  const note = useNoteFlyoutUse();
  return (
    <button type="button" onClick={() => note?.()}>
      resize
    </button>
  );
}

function panelTree(panelId: PanelId = 'properties', label = 'Properties') {
  return (
    <>
      <FlyoutPanel panelId={panelId} label={label} icon={<span>P</span>} side="right">
        <Resizer />
      </FlyoutPanel>
      <HintToast />
    </>
  );
}

function showPanel(panelId: PanelId = 'properties', label = 'Properties') {
  return render(panelTree(panelId, label));
}

const rail = (label = 'Properties') => screen.getByRole('button', { name: `Open ${label}` });

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  useUIPreferencesStore.getState().setDefaultLayout('technician');
  useSessionStore.getState().clearSelection();
  // The rails' own first-run hint is behind us.
  useHintStore.setState({ dismissed: ['flyout-panels'], hintsDisabled: false, current: null });
  resetFlyoutUses();
});

afterEach(() => {
  cleanup();
});

describe('the pin suggestion', () => {
  it('shows the second time a fly-out is opened by hand, naming it and the layout', () => {
    showPanel();
    fireEvent.click(rail());
    expect(hints().current).toBeNull();
    fireEvent.click(rail());
    expect(hints().current).toBe(pinHintId('properties'));
    expect(screen.getByText('Pin Properties to your Technician layout?')).not.toBeNull();
  });

  it("doesn't count a hover", () => {
    showPanel();
    fireEvent.mouseEnter(rail());
    fireEvent.mouseEnter(rail());
    fireEvent.click(rail());
    expect(hints().current).toBeNull();
  });

  it('counts a resize by hand', () => {
    showPanel();
    fireEvent.click(rail());
    fireEvent.click(screen.getByRole('button', { name: 'resize' }));
    expect(hints().current).toBe(pinHintId('properties'));
  });

  it("counts a resize of the real Properties panel's handle", () => {
    render(
      <>
        <FlyoutPanel panelId="properties" label="Properties" icon={<span>P</span>} side="right">
          <PropertyPanel />
        </FlyoutPanel>
        <HintToast />
      </>,
    );
    fireEvent.click(rail());
    const handle = document.querySelector('.property-panel-resize-handle')!;
    const finger = { pointerType: 'touch', isPrimary: true, pointerId: 7, button: 0 };
    fireEvent.pointerDown(handle, { ...finger, clientX: 600, clientY: 200 });
    fireEvent.pointerMove(document, { ...finger, clientX: 560, clientY: 200 });
    fireEvent.pointerUp(document, { ...finger, clientX: 560, clientY: 200 });
    expect(hints().current).toBe(pinHintId('properties'));
  });

  it('counts each panel, and each layout, on its own', () => {
    showPanel('properties', 'Properties');
    fireEvent.click(rail('Properties'));
    cleanup();
    showPanel('layers', 'Layers');
    fireEvent.click(rail('Layers'));
    expect(hints().current).toBeNull();
    act(() => useUIPreferencesStore.getState().setDefaultLayout('designer'));
    fireEvent.click(rail('Layers'));
    expect(hints().current).toBeNull();
  });

  it('pins the panel in that layout on Pin it, and asks no more', () => {
    showPanel();
    fireEvent.click(rail());
    fireEvent.click(rail());
    fireEvent.click(screen.getByRole('button', { name: 'Pin it' }));
    expect(pinned('technician', 'properties')).toBe(true);
    expect(hints().dismissed).toContain(pinHintId('properties'));
    expect(hints().current).toBeNull();
  });

  it('keeps to the layout it names while it shows', () => {
    const view = showPanel();
    fireEvent.click(rail());
    fireEvent.click(rail());
    act(() => useUIPreferencesStore.getState().setDefaultLayout('designer'));
    fireEvent.click(rail());
    fireEvent.click(rail());
    // The card redraws (the app re-renders on a layout change), still naming the first layout.
    view.rerender(panelTree());
    expect(screen.getByText('Pin Properties to your Technician layout?')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pin it' }));
    expect(pinned('technician', 'properties')).toBe(true);
    expect(pinned('designer', 'properties')).toBe(false);
  });

  it('leaves a panel pinned in the meantime pinned', () => {
    showPanel();
    fireEvent.click(rail());
    fireEvent.click(rail());
    // Pinned with its own button while the offer shows.
    act(() => useUIPreferencesStore.getState().togglePinFor('technician', 'properties'));
    fireEvent.click(screen.getByRole('button', { name: 'Pin it' }));
    expect(pinned('technician', 'properties')).toBe(true);
  });

  it('never asks again for that panel once dismissed, though it may for another', () => {
    showPanel();
    fireEvent.click(rail());
    fireEvent.click(rail());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(pinned('technician', 'properties')).toBe(false);
    fireEvent.click(rail());
    fireEvent.click(rail());
    expect(hints().current).toBeNull();
    cleanup();
    showPanel('layers', 'Layers');
    fireEvent.click(rail('Layers'));
    fireEvent.click(rail('Layers'));
    expect(hints().current).toBe(pinHintId('layers'));
  });

  it("isn't shown with hints turned off", () => {
    useHintStore.setState({ hintsDisabled: true });
    showPanel();
    fireEvent.click(rail());
    fireEvent.click(rail());
    expect(hints().current).toBeNull();
  });
});

// DSK-301: only a fly-out in Designer or Technician can be pinned. Relaxed's
// Properties is an overlay that follows the selection and never docks, so an
// offer there pinned nothing.
describe('where pinning means nothing', () => {
  it("isn't offered for Relaxed's selection overlay, however often it's resized", () => {
    act(() => useUIPreferencesStore.getState().setDefaultLayout('relaxed'));
    render(
      <>
        <FlyoutPanel
          panelId="properties"
          label="Properties"
          icon={<span>P</span>}
          side="right"
          showRail={false}
          expandOnSelection
          onDismiss={() => {}}
        >
          <Resizer />
        </FlyoutPanel>
        <HintToast />
      </>,
    );
    act(() => useSessionStore.getState().select(['shape-1']));
    const resize = screen.getByRole('button', { name: 'resize' });
    fireEvent.click(resize);
    fireEvent.click(resize);
    fireEvent.click(resize);
    expect(hints().current).toBeNull();
    expect(pinned('relaxed', 'properties')).toBe(false);
  });

  it("gives a railless panel's contents nothing to count, in any layout", () => {
    function Probe() {
      return <span>{useNoteFlyoutUse() ? 'counts' : 'silent'}</span>;
    }
    render(
      <FlyoutPanel panelId="properties" label="Properties" icon={<span>P</span>} side="right" showRail={false} expandOnSelection>
        <Probe />
      </FlyoutPanel>,
    );
    act(() => useSessionStore.getState().select(['shape-1']));
    expect(screen.getByText('silent')).not.toBeNull();
  });

  it('never offers outside the fly-out layouts', () => {
    for (const mode of ['relaxed', 'power'] as const) {
      noteFlyoutUse(mode, 'properties', 'Properties');
      noteFlyoutUse(mode, 'properties', 'Properties');
      noteFlyoutUse(mode, 'layers', 'Layers');
      noteFlyoutUse(mode, 'layers', 'Layers');
    }
    expect(hints().current).toBeNull();
  });
});
