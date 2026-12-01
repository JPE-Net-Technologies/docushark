/**
 * Where Layers shows (DSK-26): a tab beside Properties on the same side, its own
 * side panel otherwise, the floating panel in Relaxed and on a phone, and
 * nothing when it's off.
 */
import { describe, expect, it } from 'vitest';
import { layersPlacement, type LayersPlacementInputs } from './layersPlacement';
import { LAYOUT_PRESETS } from './modes';
import type { LayoutMode, PanelState } from './types';

const right: PanelState = { dock: 'right', visible: true, order: 0 };
const at = (inputs: Partial<LayersPlacementInputs>) =>
  layersPlacement({ mode: 'designer', properties: right, layers: { ...right, order: 1 }, mobileActive: false, ...inputs });

describe('layersPlacement', () => {
  it('is a tab beside Properties when both dock on the same side', () => {
    expect(at({})).toBe('tab');
    expect(at({ properties: { ...right, dock: 'left' }, layers: { ...right, dock: 'left' } })).toBe('tab');
    // Docked or flying out makes no difference: the frame is Properties' either way.
    expect(at({ mode: 'power', properties: { ...right, pinned: true } })).toBe('tab');
    expect(at({ mode: 'technician' })).toBe('tab');
  });

  it('gets its own panel when Properties is on the other side or hidden', () => {
    expect(at({ layers: { ...right, dock: 'left' } })).toBe('panel');
    expect(at({ properties: { ...right, dock: 'left' } })).toBe('panel');
    expect(at({ properties: { ...right, visible: false } })).toBe('panel');
    expect(at({ mode: 'power', properties: { ...right, visible: false } })).toBe('panel');
  });

  it('stays the floating panel in Relaxed and in the phone shell', () => {
    expect(at({ mode: 'relaxed' })).toBe('overlay');
    // A stale visible Properties override in Relaxed still never docks it.
    expect(at({ mode: 'relaxed', properties: { ...right, visible: true, pinned: true } })).toBe('overlay');
    expect(at({ mobileActive: true })).toBe('overlay');
    expect(at({ mode: 'power', mobileActive: true })).toBe('overlay');
  });

  it('is nowhere when Layers is off', () => {
    expect(at({ layers: { ...right, visible: false } })).toBe('none');
    expect(at({ mode: 'relaxed', layers: { ...right, visible: false } })).toBe('none');
    expect(at({ mobileActive: true, layers: { ...right, visible: false } })).toBe('none');
  });

  it('puts Layers beside Properties in every layout that shows both by default', () => {
    const presets = (mode: LayoutMode) =>
      layersPlacement({ mode, properties: LAYOUT_PRESETS[mode].properties, layers: LAYOUT_PRESETS[mode].layers, mobileActive: false });
    expect(presets('designer')).toBe('tab');
    expect(presets('technician')).toBe('tab');
    expect(presets('power')).toBe('tab');
    expect(presets('relaxed')).toBe('none');
  });
});
