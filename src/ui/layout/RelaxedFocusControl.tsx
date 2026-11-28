/**
 * RelaxedFocusControl — the writing-first focus switch.
 *
 * A segmented Write / Split / Canvas control shown in the toolbar only while
 * the Relaxed layout is active. It's the convenient, all-skill-levels way to
 * move between the expanded prose editor and the canvas (the design driver for
 * the prose-first rework), and the seed of the single-pane switcher a future
 * mobile (PWA) layout will reuse.
 *
 * On a narrow viewport the `Split` segment is dropped (no room for side-by-side)
 * — matching `resolveRegions`, which collapses split to single-pane prose there.
 */

import type { ReactNode } from 'react';
import { commandShortcut } from '../../engine/CommandRegistry';
import { PenLine, Columns2, Workflow } from 'lucide-react';
import { Icon } from '../icons';
import { useSessionStore } from '../../store/sessionStore';
import { useBreakpoint } from './useBreakpoint';
import { paneBand } from './modes';
import type { RelaxedFocus } from './types';
import './RelaxedFocusControl.css';

interface Segment {
  id: RelaxedFocus;
  label: string;
  icon: ReactNode;
}

export function RelaxedFocusControl() {
  const focus = useSessionStore((s) => s.relaxedFocus);
  const setRelaxedFocus = useSessionStore((s) => s.setRelaxedFocus);
  // No Split where the panes are laid out narrow: a phone, either way up (DSK-261).
  const allowSplit = paneBand(useBreakpoint()) !== 'narrow';

  const segments: Segment[] = [
    { id: 'write', label: 'Write', icon: <Icon icon={PenLine} size={14} /> },
    ...(allowSplit
      ? [{ id: 'split' as const, label: 'Split', icon: <Icon icon={Columns2} size={14} /> }]
      : []),
    { id: 'diagram', label: 'Canvas', icon: <Icon icon={Workflow} size={14} /> },
  ];

  // When Split is unavailable, a lingering 'split' focus reads as document-primary
  // (write) per resolveRegions — reflect that in the active highlight.
  const active: RelaxedFocus = !allowSplit && focus === 'split' ? 'write' : focus;

  return (
    <div className="relaxed-focus-control" role="group" aria-label="Editor focus">
      {segments.map((seg) => (
        <button
          key={seg.id}
          type="button"
          className={`relaxed-focus-segment ${active === seg.id ? 'active' : ''}`}
          onClick={() => setRelaxedFocus(seg.id)}
          aria-pressed={active === seg.id}
          title={`${seg.label} (${commandShortcut('view.cycleRelaxedFocus') ?? ''} to cycle)`}
        >
          {seg.icon}
          <span className="relaxed-focus-segment-label">{seg.label}</span>
        </button>
      ))}
    </div>
  );
}

