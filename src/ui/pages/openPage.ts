/**
 * Open a page, in the view it needs (DSK-261).
 *
 * In Relaxed, a diagram opens in the canvas and a writing page in the text, so
 * picking a page never means finding the Write · Split · Canvas switch first.
 * Split already shows both, so it stays, except where the panes are laid out
 * narrow (a phone, either way up): there Split shows the text alone.
 *
 * The other layouts keep the view as it is for now; DSK-263 brings them the
 * same rule.
 */

import { paneBand } from '../layout/modes';
import { readBreakpointState } from '../layout/useBreakpoint';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import type { PageKind } from './pageLabel';

/** Show a page, switching Relaxed's view to the text or the canvas when it isn't on screen. */
export function openPage(kind: PageKind, id: string): void {
  if (kind === 'prose') useRichTextPagesStore.getState().setActivePage(id);
  else usePageStore.getState().setActivePage(id);

  if (useUIPreferencesStore.getState().layout.defaultMode !== 'relaxed') return;
  const session = useSessionStore.getState();
  const focus = session.relaxedFocus;
  const onePane = paneBand(readBreakpointState()) === 'narrow';
  const textShown = focus === 'write' || focus === 'split';
  const canvasShown = focus === 'diagram' || (focus === 'split' && !onePane);
  if (kind === 'prose' && !textShown) session.setRelaxedFocus('write');
  else if (kind === 'canvas' && !canvasShown) session.setRelaxedFocus('diagram');
}
