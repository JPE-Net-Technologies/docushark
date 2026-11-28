/**
 * Whether the page bar stands in for the tab rows (DSK-261): in Relaxed,
 * wherever the panes are laid out narrow (a phone standing up, a phone on its
 * side, or a small window). One page shows at a time there.
 */

import { paneBand } from '../layout/modes';
import { useBreakpoint } from '../layout/useBreakpoint';
import { useActiveLayoutMode } from '../layout/useLayout';

export function usePageBar(): boolean {
  const mode = useActiveLayoutMode();
  const narrow = paneBand(useBreakpoint()) === 'narrow';
  return mode === 'relaxed' && narrow;
}
