/**
 * Settings → Layout — power-user surface for customizing each layout's panel
 * arrangement. Phase A renders a simple per-panel dock dropdown per layout,
 * plus reset and the custom-chrome toggle. A drag-between-columns visual
 * editor is on the backlog.
 */

import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import {
  FLYOUT_LAYOUTS,
  isFlyoutLayout,
  LAYOUT_DESCRIPTIONS,
  LAYOUT_LABELS,
  LAYOUT_PRESETS,
  resolvePanelState,
} from '../layout/modes';
import {
  LAYOUT_MODES,
  PANEL_IDS,
  READING_WIDTHS,
  READING_WIDTH_DESCRIPTIONS,
  READING_WIDTH_LABELS,
  PROSE_MARGINS,
  PROSE_MARGIN_DESCRIPTIONS,
  PROSE_MARGIN_LABELS,
  type DockSide,
  type LayoutMode,
  type PanelId,
  type PanelState,
} from '../layout/types';
import { LayoutThumbnail } from '../layout/LayoutThumbnail';
import { layersPlacement } from '../layout/layersPlacement';
import { RibbonOrderSettings } from './RibbonOrderSettings';
import './LayoutSettings.css';
import { RichSelect, type RichSelectItem } from '../components/RichSelect';

const PANEL_LABELS: Record<PanelId, string> = {
  document: 'Document',
  properties: 'Properties',
  layers: 'Layers',
  navigator: 'Pages',
};

const DOCK_LABELS: Record<DockSide, string> = {
  left: 'Left',
  right: 'Right',
};

const DOCK_ITEMS: RichSelectItem<DockSide>[] = (['left', 'right'] as const).map((side) => ({
  value: side,
  label: DOCK_LABELS[side],
}));

export interface LayoutSettingsProps {
  /**
   * Render as a section within a larger settings panel (Appearance) — uses an
   * `h4` section heading instead of the standalone `h3`, so heading levels
   * stay sane when nested. Defaults to standalone.
   */
  embedded?: boolean;
}

export function LayoutSettings({ embedded = false }: LayoutSettingsProps = {}) {
  const layout = useUIPreferencesStore((s) => s.layout);
  const setDefaultLayout = useUIPreferencesStore((s) => s.setDefaultLayout);
  const setPanelDockFor = useUIPreferencesStore((s) => s.setPanelDockFor);
  const setPanelVisibleFor = useUIPreferencesStore((s) => s.setPanelVisibleFor);
  const togglePinFor = useUIPreferencesStore((s) => s.togglePinFor);
  const resetLayoutCustomization = useUIPreferencesStore((s) => s.resetLayoutCustomization);
  const setReadingWidth = useUIPreferencesStore((s) => s.setReadingWidth);
  const setProseMargins = useUIPreferencesStore((s) => s.setProseMargins);
  const proseMargins = layout.proseMargins ?? 'normal';

  const handleReset = () => {
    const ok = window.confirm(
      'Reset all layout customization across all four layouts? This also forgets per-document layout memory. Cannot be undone.'
    );
    if (ok) resetLayoutCustomization();
  };

  return (
    <div className="layout-settings">
      <header className="layout-settings-header">
        {embedded ? <h4 className="settings-group-title">Layout</h4> : <h3>Layout</h3>}
        <p>
          Customize how each layout arranges its panels. Changes are scoped to
          the layout you're editing — switching to another layout never carries
          unexpected state with it.
        </p>
      </header>

      <section className="layout-settings-section">
        <h4>Default layout for new documents</h4>
        <div className="layout-settings-default-row">
          {LAYOUT_MODES.map((mode) => (
            <label key={mode} className={`layout-settings-default-option ${layout.defaultMode === mode ? 'active' : ''}`}>
              <input
                type="radio"
                name="default-layout"
                value={mode}
                checked={layout.defaultMode === mode}
                onChange={() => setDefaultLayout(mode)}
              />
              <LayoutThumbnail mode={mode} active={layout.defaultMode === mode} />
              <div className="layout-settings-default-text">
                <div className="layout-settings-default-name">{LAYOUT_LABELS[mode]}</div>
                <div className="layout-settings-default-desc">{LAYOUT_DESCRIPTIONS[mode]}</div>
              </div>
            </label>
          ))}
        </div>
      </section>

      <section className="layout-settings-section">
        <h4>Reading width</h4>
        <p className="layout-settings-section-hint">
          How wide the writing column grows before it stops. Applies wherever
          prose is the main region, including alongside the canvas.
        </p>
        <div className="layout-settings-reading-row">
          {READING_WIDTHS.map((width) => (
            <label
              key={width}
              className={`layout-settings-reading-option ${layout.readingWidth === width ? 'active' : ''}`}
            >
              <input
                type="radio"
                name="reading-width"
                value={width}
                checked={layout.readingWidth === width}
                onChange={() => setReadingWidth(width)}
              />
              <div className="layout-settings-default-text">
                <div className="layout-settings-default-name">{READING_WIDTH_LABELS[width]}</div>
                <div className="layout-settings-default-desc">
                  {READING_WIDTH_DESCRIPTIONS[width]}
                </div>
              </div>
            </label>
          ))}
        </div>
      </section>

      <section className="layout-settings-section">
        <h4>Margins</h4>
        <p className="layout-settings-section-hint">
          The space beside the text, wherever you write. Paper Mode keeps the
          PDF&apos;s own page margins.
        </p>
        <div className="layout-settings-reading-row">
          {PROSE_MARGINS.map((margins) => (
            <label
              key={margins}
              className={`layout-settings-reading-option ${proseMargins === margins ? 'active' : ''}`}
            >
              <input
                type="radio"
                name="prose-margins"
                value={margins}
                checked={proseMargins === margins}
                onChange={() => setProseMargins(margins)}
              />
              <div className="layout-settings-default-text">
                <div className="layout-settings-default-name">{PROSE_MARGIN_LABELS[margins]}</div>
                <div className="layout-settings-default-desc">
                  {PROSE_MARGIN_DESCRIPTIONS[margins]}
                </div>
              </div>
            </label>
          ))}
        </div>
      </section>

      <RibbonOrderSettings />

      {LAYOUT_MODES.map((mode) => (
        <LayoutEditor
          key={mode}
          mode={mode}
          overrides={layout.modeOverrides[mode]}
          onSetDock={(panel, dock) => setPanelDockFor(mode, panel, dock)}
          onSetVisible={(panel, visible) => setPanelVisibleFor(mode, panel, visible)}
          onTogglePin={(panel) => togglePinFor(mode, panel)}
        />
      ))}

      <section className="layout-settings-section">
        <h4>Reset</h4>
        <button type="button" className="layout-settings-reset" onClick={handleReset}>
          Reset all layout customization
        </button>
      </section>
    </div>
  );
}

interface LayoutEditorProps {
  mode: LayoutMode;
  overrides: Partial<Record<PanelId, PanelState>>;
  onSetDock: (panel: PanelId, dock: DockSide) => void;
  onSetVisible: (panel: PanelId, visible: boolean) => void;
  onTogglePin: (panel: PanelId) => void;
}

/** Where pinning means something: the layouts whose panels fly out (DSK-50). */
const PIN_LAYOUTS = FLYOUT_LAYOUTS.map((mode) => LAYOUT_LABELS[mode]).join(' and ');

function LayoutEditor({ mode, overrides, onSetDock, onSetVisible, onTogglePin }: LayoutEditorProps) {
  const flyouts = isFlyoutLayout(mode);
  return (
    <section className="layout-settings-section">
      <div className="layout-settings-mode-header">
        <LayoutThumbnail mode={mode} width={64} height={40} />
        <div>
          <h4>{LAYOUT_LABELS[mode]}</h4>
          <p className="layout-settings-mode-desc">{LAYOUT_DESCRIPTIONS[mode]}</p>
        </div>
      </div>
      <table className="layout-settings-table">
        <thead>
          <tr>
            <th>Panel</th>
            <th>Visible</th>
            <th>Dock</th>
            <th>Pinned</th>
          </tr>
        </thead>
        <tbody>
          {PANEL_IDS.map((panel) => {
            const state = resolvePanelState(mode, panel, overrides[panel]);
            const preset = LAYOUT_PRESETS[mode][panel];
            const hasOverride = overrides[panel] !== undefined;
            // Docked on Properties' side, Layers is a tab of its panel (DSK-26),
            // which moves and pins as one.
            const layersTab =
              panel === 'layers' &&
              layersPlacement({
                mode,
                properties: resolvePanelState(mode, 'properties', overrides.properties),
                layers: state,
                mobileActive: false,
              }) === 'tab';
            return (
              <tr key={panel}>
                <td>
                  {PANEL_LABELS[panel]}
                  {hasOverride && (
                    <span className="layout-settings-customized" title={`Default: ${preset.visible ? DOCK_LABELS[preset.dock] : 'hidden'}`}>
                      • customized
                    </span>
                  )}
                  {layersTab && <span className="layout-settings-note">A tab beside Properties</span>}
                </td>
                <td>
                  <input
                    type="checkbox"
                    checked={state.visible}
                    onChange={(e) => onSetVisible(panel, e.target.checked)}
                  />
                </td>
                <td>
                  <RichSelect
                    size="compact"
                    label={`${LAYOUT_LABELS[mode]}: ${PANEL_LABELS[panel]} dock`}
                    value={state.dock}
                    items={DOCK_ITEMS}
                    onChange={(next) => onSetDock(panel, next)}
                    disabled={!state.visible}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    checked={flyouts && (state.pinned ?? false)}
                    onChange={() => onTogglePin(panel)}
                    disabled={!flyouts || !state.visible || layersTab}
                    title={
                      !flyouts
                        ? `Only ${PIN_LAYOUTS} have fly-out panels to pin`
                        : !state.visible
                        ? 'Pin only applies when the panel is visible'
                        : layersTab
                          ? 'Pinned with Properties, whose panel it shares'
                          : 'Pin this panel open (skips fly-out auto-collapse)'
                    }
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
