/**
 * Where the pages show (DSK-263): the strip under the top bar, or the Pages
 * sidebar in its place, from one rule for every screen.
 *
 * - **Wide** (1,024 px and up): the strip, or, when the sidebar is turned on
 *   for the layout, the sidebar docked in its place (flying out in Designer
 *   and Technician, as the layouts manage their panels).
 * - **Medium and narrow:** the strip; the sidebar opens over the page on
 *   request and closes once a page is picked, so the text keeps its width.
 *   Whether the sidebar is turned on is remembered, and only its arrangement
 *   changes with the width.
 * - **A phone in Relaxed** (narrow or short): the page bar and its sheet
 *   instead (DSK-261).
 * - **Full screen** hides both, as a browser's does.
 */

import type { ViewportBand } from '../../platform/device';

export interface PagesPlacementInputs {
  /** The editor shows (not the Documents surface). */
  editorView: boolean;
  /** The phone's page bar stands in for the strip. */
  pageBar: boolean;
  /** The writing view fills the window. */
  fullscreen: boolean;
  /** The layout has the Pages sidebar turned on. */
  sidebarOn: boolean;
  /** The band the panes are laid out for (`paneBand`). */
  band: ViewportBand;
  /** The experimental phone shell, which has no docked panels. */
  mobileActive: boolean;
  /** The sidebar was asked for over the page. */
  overlayOpen: boolean;
}

export interface PagesPlacement {
  strip: boolean;
  /** The sidebar docked in the strip's place. */
  sidebarDocked: boolean;
  /** The sidebar over the page. */
  sidebarOver: boolean;
}

/** Whether the window has room to dock the sidebar. */
export function sidebarDocks(band: ViewportBand, mobileActive: boolean): boolean {
  return band === 'wide' && !mobileActive;
}

export function pagesPlacement(inputs: PagesPlacementInputs): PagesPlacement {
  const docks = sidebarDocks(inputs.band, inputs.mobileActive);
  // Docked whatever the view, as the other panels are: the Documents surface lies over it.
  const sidebarDocked = docks && inputs.sidebarOn;
  const shown = inputs.editorView && !inputs.pageBar && !inputs.fullscreen;
  return {
    strip: shown && !sidebarDocked,
    sidebarDocked,
    sidebarOver: shown && !docks && inputs.overlayOpen,
  };
}
