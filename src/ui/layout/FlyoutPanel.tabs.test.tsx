/**
 * The flyout of a panel with tabs (DSK-26): a rail button per tab, the tab row
 * in its header, staying open in use when the selection ends, opening on
 * request, and saying when the selection opened it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { FlyoutPanel, type FlyoutPanelProps } from './FlyoutPanel';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';

// Mirrors AUTO_COLLAPSE_DELAY_MS in FlyoutPanel.tsx.
const AUTO_COLLAPSE_DELAY_MS = 500;

function renderPanel(props: Partial<FlyoutPanelProps> = {}) {
  return render(
    <FlyoutPanel panelId="properties" label="Properties and Layers" icon={<span>P</span>} side="right" {...props}>
      <button type="button">inside</button>
      <div data-testid="row">a row</div>
    </FlyoutPanel>,
  );
}

const body = (container: HTMLElement) => container.querySelector('.flyout-panel-body');

beforeEach(() => {
  localStorage.clear();
  useUIPreferencesStore.getState().reset();
  act(() => useSessionStore.getState().clearSelection());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('rail buttons', () => {
  const rail = (onProperties = vi.fn(), onLayers = vi.fn()) => ({
    railButtons: [
      { id: 'properties', label: 'Properties', icon: <span>P</span>, onActivate: onProperties },
      { id: 'layers', label: 'Layers', icon: <span>L</span>, onActivate: onLayers },
    ],
  });

  it('draws one per tab, and each opens the panel after picking its tab', () => {
    const onLayers = vi.fn();
    const { container } = renderPanel(rail(vi.fn(), onLayers));
    expect(screen.getAllByRole('button', { name: /^Open / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Open Properties',
      'Open Layers',
    ]);
    expect(body(container)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Layers' }));
    expect(onLayers).toHaveBeenCalledTimes(1);
    expect(body(container)).not.toBeNull();
  });

  it('opens a closed panel on hover, but hovering one on an open panel leaves its tab alone', () => {
    const onProperties = vi.fn();
    const onLayers = vi.fn();
    const { container } = renderPanel(rail(onProperties, onLayers));
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Open Layers' }));
    expect(onLayers).toHaveBeenCalledTimes(1);
    expect(body(container)).not.toBeNull();
    // The pointer overshooting the body onto the other half of the rail.
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Open Properties' }));
    expect(onProperties).not.toHaveBeenCalled();
  });
});

it('draws the header title it is given in place of the label', () => {
  act(() => useSessionStore.getState().select(['s1']));
  renderPanel({ expandOnSelection: true, headerTitle: <div role="tablist" aria-label="tabs" /> });
  expect(screen.getByRole('tablist', { name: 'tabs' })).toBeTruthy();
  expect(document.querySelector('.flyout-panel-header-title')).toBeNull();
  // The label still names the open panel.
  expect(screen.getByRole('region', { name: 'Properties and Layers' })).toBeTruthy();
});

describe('the selection ending', () => {
  function openedBySelection(props: Partial<FlyoutPanelProps>) {
    act(() => useSessionStore.getState().select(['s1']));
    const view = renderPanel({ expandOnSelection: true, ...props });
    expect(body(view.container)).not.toBeNull();
    return view;
  }

  it('leaves a panel in use open when it keeps open without a selection', () => {
    const { container } = openedBySelection({ keepOpenWithoutSelection: true });
    vi.useFakeTimers();
    // The pointer is in the panel: a shape deleted from the list was the selection.
    fireEvent.mouseEnter(body(container)!);
    act(() => useSessionStore.getState().clearSelection());
    act(() => {
      vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
    });
    expect(body(container)).not.toBeNull();
  });

  it('still closes it when the panel is not in use', () => {
    const { container } = openedBySelection({ keepOpenWithoutSelection: true });
    vi.useFakeTimers();
    act(() => useSessionStore.getState().clearSelection());
    act(() => {
      vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
    });
    expect(body(container)).toBeNull();
  });

  it('still closes a panel that has nothing to show without a selection', () => {
    const { container } = openedBySelection({});
    vi.useFakeTimers();
    fireEvent.mouseEnter(body(container)!);
    act(() => useSessionStore.getState().clearSelection());
    act(() => {
      vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
    });
    expect(body(container)).toBeNull();
  });
});

it('says when the selection opens it, and not when a click does', () => {
  const onAutoExpand = vi.fn();
  const { container } = renderPanel({ expandOnSelection: true, onAutoExpand });
  fireEvent.click(screen.getByRole('button', { name: 'Open Properties and Layers' }));
  expect(onAutoExpand).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(body(container)).toBeNull();
  act(() => useSessionStore.getState().select(['s1']));
  expect(onAutoExpand).toHaveBeenCalledTimes(1);
  expect(body(container)).not.toBeNull();
});

it('opens when its signal changes, but not for the signal it mounted with', () => {
  const view = renderPanel({ openSignal: 3 });
  expect(body(view.container)).toBeNull();
  view.rerender(
    <FlyoutPanel panelId="properties" label="Properties and Layers" icon={<span>P</span>} side="right" openSignal={4}>
      <div>content</div>
    </FlyoutPanel>,
  );
  expect(body(view.container)).not.toBeNull();
});

it('stays open when focus drops to nothing while the pointer is inside it', () => {
  const { container } = renderPanel();
  fireEvent.click(screen.getByRole('button', { name: 'Open Properties and Layers' }));
  const panel = body(container)!;
  fireEvent.mouseEnter(panel);
  vi.useFakeTimers();
  // A click on an unfocusable row: focus leaves the button for nothing.
  fireEvent.blur(screen.getByRole('button', { name: 'inside' }), { relatedTarget: null });
  act(() => {
    vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
  });
  expect(body(container)).not.toBeNull();
  // With the pointer gone, focus leaving still closes it.
  fireEvent.mouseLeave(panel, { buttons: 0 });
  act(() => {
    vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
  });
  expect(body(container)).toBeNull();
});

it('forgets the pointer was inside once it closes under it', () => {
  const { container } = renderPanel();
  const rail = screen.getByRole('button', { name: 'Open Properties and Layers' });
  fireEvent.click(rail);
  fireEvent.mouseEnter(body(container)!);
  // Closed with the pointer still over it: no mouseleave follows.
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(body(container)).toBeNull();
  fireEvent.click(rail);
  vi.useFakeTimers();
  // Opened again, focus leaving for nothing closes it, as for any flyout.
  fireEvent.blur(screen.getByRole('button', { name: 'inside' }), { relatedTarget: null });
  act(() => {
    vi.advanceTimersByTime(AUTO_COLLAPSE_DELAY_MS + 100);
  });
  expect(body(container)).toBeNull();
});
