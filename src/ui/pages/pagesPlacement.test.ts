/**
 * Where the pages show (DSK-263): the strip, or the Pages sidebar docked in
 * its place on a wide window and over the page on a narrower one; the page
 * bar on a phone in Relaxed; nothing in full screen.
 */
import { describe, expect, it } from 'vitest';
import { pagesPlacement, type PagesPlacementInputs } from './pagesPlacement';

const base: PagesPlacementInputs = {
  editorView: true,
  pageBar: false,
  fullscreen: false,
  sidebarOn: false,
  band: 'wide',
  mobileActive: false,
  overlayOpen: false,
};
const at = (inputs: Partial<PagesPlacementInputs>) => pagesPlacement({ ...base, ...inputs });

describe('pagesPlacement', () => {
  it('shows the strip by default', () => {
    expect(at({})).toEqual({ strip: true, sidebarDocked: false, sidebarOver: false });
    expect(at({ band: 'medium' })).toEqual({ strip: true, sidebarDocked: false, sidebarOver: false });
  });

  it('docks the sidebar in the strip’s place on a wide window', () => {
    expect(at({ sidebarOn: true })).toEqual({ strip: false, sidebarDocked: true, sidebarOver: false });
  });

  it('keeps the strip on a narrower window, and lays the sidebar over the page only when asked', () => {
    expect(at({ sidebarOn: true, band: 'medium' })).toEqual({ strip: true, sidebarDocked: false, sidebarOver: false });
    expect(at({ band: 'medium', overlayOpen: true })).toEqual({ strip: true, sidebarDocked: false, sidebarOver: true });
    // A wide window docks instead.
    expect(at({ overlayOpen: true }).sidebarOver).toBe(false);
  });

  it('gives way to the page bar on a phone', () => {
    expect(at({ pageBar: true, band: 'narrow', overlayOpen: true })).toEqual({
      strip: false,
      sidebarDocked: false,
      sidebarOver: false,
    });
  });

  it('hides the strip in full screen and on the Documents surface', () => {
    expect(at({ fullscreen: true }).strip).toBe(false);
    expect(at({ fullscreen: true, band: 'medium', overlayOpen: true }).sidebarOver).toBe(false);
    expect(at({ editorView: false }).strip).toBe(false);
  });

  it('never docks the sidebar in the phone shell', () => {
    expect(at({ sidebarOn: true, mobileActive: true })).toMatchObject({ strip: true, sidebarDocked: false });
  });
});
