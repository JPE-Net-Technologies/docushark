/**
 * SidePanelTabs — the tab row of the side panel that Properties and Layers
 * share when they dock on the same side (DSK-26).
 *
 * An ARIA tablist with one tab stop: ← and → move to the next tab and show it,
 * and Home and End go to the ends. Tabs come from a list (`SIDE_PANEL_TABS`),
 * so a later tab (comments, history) joins with an id in `SidePanelTabId` and
 * an entry here, and no new plumbing.
 *
 * Only the active tab's content is mounted, so only the active tab names a
 * panel (`aria-controls`). `SharedPanelTabs` is the row bound to the stores;
 * the flyout draws it in its header, and the docked panel at its top.
 */

import { useEffect, useRef } from 'react';
import { useDocumentStore } from '../../store/documentStore';
import { useSessionStore } from '../../store/sessionStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import type { SidePanelTabId } from './types';
import './SidePanelTabs.css';

export interface SidePanelTab {
  id: SidePanelTabId;
  label: string;
  /** A count beside the label, as "Layers 24". Absent or 0 shows none. */
  badge?: number;
}

/** The element the active tab's content renders in. */
export const SIDE_PANEL_TABPANEL_ID = 'side-panel-tabpanel';

export function sidePanelTabElementId(id: SidePanelTabId): string {
  return `side-panel-tab-${id}`;
}

interface SidePanelTabsProps {
  tabs: readonly SidePanelTab[];
  active: SidePanelTabId;
  onSelect: (id: SidePanelTabId) => void;
  className?: string | undefined;
}

export function SidePanelTabs({ tabs, active, onSelect, className }: SidePanelTabsProps) {
  const buttons = useRef(new Map<SidePanelTabId, HTMLButtonElement>());

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const index = tabs.findIndex((tab) => tab.id === active);
    let next = -1;
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const tab = tabs[next]!;
    onSelect(tab.id);
    buttons.current.get(tab.id)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Side panel"
      className={`side-panel-tabs${className ? ` ${className}` : ''}`}
      onKeyDown={handleKeyDown}
    >
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              if (el) buttons.current.set(tab.id, el);
              else buttons.current.delete(tab.id);
            }}
            type="button"
            role="tab"
            id={sidePanelTabElementId(tab.id)}
            aria-selected={selected}
            aria-controls={selected ? SIDE_PANEL_TABPANEL_ID : undefined}
            tabIndex={selected ? 0 : -1}
            className={`side-panel-tab${selected ? ' is-active' : ''}`}
            onClick={() => onSelect(tab.id)}
          >
            <span className="side-panel-tab-label">{tab.label}</span>
            {/* The space keeps the accessible name "Layers 24"; a flex row doesn't draw it. */}
            {tab.badge ? (
              <>
                {' '}
                <span className="side-panel-tab-badge">{tab.badge}</span>
              </>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The two tabs as they read now. The count is the top-level layers, as the
 * floating Layers panel's header counts them.
 */
export function useSharedPanelTabs(): readonly SidePanelTab[] {
  const count = useDocumentStore((state) => state.shapeOrder.length);
  return [
    { id: 'properties', label: 'Properties' },
    { id: 'layers', label: 'Layers', badge: count },
  ];
}

/** The Properties and Layers tabs, bound to the remembered tab. */
export function SharedPanelTabs({ className }: { className?: string | undefined }) {
  const tabs = useSharedPanelTabs();
  const active = useUIPreferencesStore((state) => state.sidePanelTab);
  const setTab = useUIPreferencesStore((state) => state.setSidePanelTab);
  return <SidePanelTabs tabs={tabs} active={active} onSelect={setTab} className={className} />;
}

/**
 * More, in the selection bar, and "Show properties" ask for the properties
 * (DSK-225): while Layers shares the panel, they show its Properties tab,
 * docked or flying out.
 */
export function usePropertiesRequestShowsTab(layersTab: boolean): void {
  const requested = useSessionStore((state) => state.propertiesRequested);
  // As More is pressed, not again later: it stays requested until dismissed,
  // and a tab chosen since then is the user's.
  const wasRequested = useRef(requested);
  useEffect(() => {
    if (requested && !wasRequested.current && layersTab) {
      useUIPreferencesStore.getState().setSidePanelTab('properties');
    }
    wasRequested.current = requested;
  }, [requested, layersTab]);
}
