/**
 * General Settings component for the Settings sheet.
 *
 * Contains:
 * - Default style profile
 * - Show/hide static properties
 * - Hide default style profiles
 * - Selection bar + minimap + layer-click focus
 *
 * (The connector routing default moved to last-used memory, set from the
 * canvas toolbar's connector dropdown — there's no knob for it here anymore.)
 *
 * On the shared tile system (JP-253), same as Appearance. The four checkboxes
 * become toggle tiles: a checkbox plus a separate label plus a hint below was
 * three elements to say one thing.
 */

import { useMemo } from 'react';
import { Crosshair, Eye, EyeOff, Hand, Lightbulb, Map, MousePointer2, Palette, RotateCcw, Shapes, Monitor } from 'lucide-react';
import { useHintStore } from '../../store/hintStore';
import { MAX_TWO_FINGER_WAIT_MS, useSettingsStore } from '../../store/settingsStore';
import { useStyleProfileStore } from '../../store/styleProfileStore';
import { RichSelect, type RichSelectItem } from '../components/RichSelect';
import { ActionTile, CustomTile, FillTile, TileGroup, ToggleTile } from '../tiles/Tile';
import { confirmDialog } from '../confirm/confirmStore';
import './GeneralSettings.css';

export function GeneralSettings() {
  const defaultStyleProfileId = useSettingsStore((state) => state.defaultStyleProfileId);
  const setDefaultStyleProfileId = useSettingsStore((state) => state.setDefaultStyleProfileId);
  const showStaticProperties = useSettingsStore((state) => state.showStaticProperties);
  const setShowStaticProperties = useSettingsStore((state) => state.setShowStaticProperties);
  const hideDefaultStyleProfiles = useSettingsStore((state) => state.hideDefaultStyleProfiles);
  const setHideDefaultStyleProfiles = useSettingsStore((state) => state.setHideDefaultStyleProfiles);
  const showMinimap = useSettingsStore((state) => state.showMinimap);
  const setShowMinimap = useSettingsStore((state) => state.setShowMinimap);
  const showSelectionBar = useSettingsStore((state) => state.showSelectionBar);
  const setShowSelectionBar = useSettingsStore((state) => state.setShowSelectionBar);
  const layerClickFocusShape = useSettingsStore((state) => state.layerClickFocusShape);
  const setLayerClickFocusShape = useSettingsStore((state) => state.setLayerClickFocusShape);
  const twoFingerWaitMs = useSettingsStore((state) => state.twoFingerWaitMs);
  const setTwoFingerWait = useSettingsStore((state) => state.setTwoFingerWait);
  const resetSettings = useSettingsStore((state) => state.resetSettings);
  const hintsDisabled = useHintStore((state) => state.hintsDisabled);
  const setHintsDisabled = useHintStore((state) => state.setHintsDisabled);
  const dismissedHints = useHintStore((state) => state.dismissed.length);
  const resetDismissedHints = useHintStore((state) => state.resetDismissed);

  const profiles = useStyleProfileStore((state) => state.profiles);

  const handleStyleProfileChange = (value: string) => {
    setDefaultStyleProfileId(value === '' ? null : value);
  };

  const styleProfileItems = useMemo<RichSelectItem<string>[]>(
    () => [
      { value: '', label: 'None (Use Tool Defaults)' },
      ...profiles
        .filter((profile) => !hideDefaultStyleProfiles || !profile.id.startsWith('default-'))
        .map((profile) => ({ value: profile.id, label: profile.name })),
    ],
    [profiles, hideDefaultStyleProfiles]
  );

  const activeProfileName =
    styleProfileItems.find((i) => i.value === (defaultStyleProfileId ?? ''))?.label ?? 'None';

  return (
    <div className="general-settings">
      <h3 className="settings-section-title">General</h3>

      <TileGroup title="Shapes" icon={Shapes}>
        <CustomTile
          wide
          icon={Palette}
          label="Default style profile"
          value={activeProfileName}
          hint="New shapes are created with this style applied."
        >
          <RichSelect
            value={defaultStyleProfileId ?? ''}
            onChange={handleStyleProfileChange}
            items={styleProfileItems}
            ariaLabel="Default Style Profile"
            className="settings-select"
            align="end"
          />
        </CustomTile>
      </TileGroup>

      <TileGroup title="Display" icon={Monitor}>
        <ToggleTile
          icon={Eye}
          label="Static properties"
          checked={showStaticProperties}
          onCheckedChange={setShowStaticProperties}
          hint="Show read-only properties (like ID) in the Property Panel."
        />

        <ToggleTile
          icon={EyeOff}
          label="Hide default style profiles"
          checked={hideDefaultStyleProfiles}
          onCheckedChange={setHideDefaultStyleProfiles}
          hint="Show only your custom profiles in the Property Panel."
        />

        <ToggleTile
          icon={MousePointer2}
          label="Selection bar"
          checked={showSelectionBar}
          onCheckedChange={setShowSelectionBar}
          hint="Selecting a shape shows its style and colours beside it, with More for the Properties panel. Off, selecting opens the panel."
        />

        <ToggleTile
          icon={Map}
          label="Minimap"
          checked={showMinimap}
          onCheckedChange={setShowMinimap}
          hint="An overview for getting around large canvases. Also the map button in the zoom controls."
        />

        <ToggleTile
          icon={Crosshair}
          label="Auto-focus on layer click"
          checked={layerClickFocusShape}
          onCheckedChange={setLayerClickFocusShape}
          hint="Pan the camera to a shape when you click it in the Layers panel."
        />
      </TileGroup>

      <TileGroup title="Touch" icon={Hand}>
        <FillTile
          icon={Hand}
          label="Two-finger wait"
          value={twoFingerWaitMs}
          onValueChange={setTwoFingerWait}
          min={0}
          max={MAX_TWO_FINGER_WAIT_MS}
          step={10}
          unit="ms"
          hint="On a touch screen, a press on the canvas waits this long for a second finger, so panning or pinching with two fingers doesn't select what's under them. Raise it if it still does; 0 doesn't wait."
        />
      </TileGroup>

      <TileGroup title="Hints" icon={Lightbulb}>
        <ToggleTile
          icon={Lightbulb}
          label="Onboarding hints"
          checked={!hintsDisabled}
          onCheckedChange={(on) => setHintsDisabled(!on)}
          hint="Short tips the first times you use the canvas, the panels and the command palette."
        />
        <ActionTile
          icon={RotateCcw}
          label="Show dismissed hints again"
          value={dismissedHints === 0 ? 'None dismissed' : `${dismissedHints} dismissed`}
          onClick={resetDismissedHints}
          hint="The hints you've dismissed will show again when they apply."
        />
      </TileGroup>

      <TileGroup title="Reset" icon={RotateCcw}>
        <ActionTile
          danger
          icon={RotateCcw}
          label="Reset settings"
          value="Back to defaults"
          onClick={() => {
            // The app's own danger confirm, not the browser's (DSK-198).
            void confirmDialog({
              title: 'Reset settings?',
              message: 'Everything on this tab goes back to its shipped value.',
              confirmLabel: 'Reset settings',
              danger: true,
            }).then((ok) => {
              if (ok) {
                resetSettings();
                // Hints are on this tab too: back on, the dismissed ones kept.
                setHintsDisabled(false);
              }
            });
          }}
          hint="Everything on this tab, restored to its shipped value."
        />
      </TileGroup>
    </div>
  );
}
