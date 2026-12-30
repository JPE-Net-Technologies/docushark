/**
 * Settings modal with tab-based navigation.
 *
 * Features:
 * - Tab infrastructure for multiple settings sections
 * - Documents management (new, open, save, import/export)
 * - General settings (connector defaults, style profile defaults, display options)
 * - Appearance (theme, canvas grid, layout customization, window chrome)
 * - Storage management (images and icons)
 * - Style Profile settings
 */

import { useState, useEffect } from 'react';
import { isEscapeForMenuAbove } from './components/escapeLayers';
import { useBackdropDismiss } from './components/useBackdropDismiss';
import { Settings, Package, Palette, SwatchBook, Info } from 'lucide-react';
import { GeneralSettings } from './settings/GeneralSettings';
import { StyleProfileSettings } from './settings/StyleProfileSettings';
import { BackupSettings } from './settings/BackupSettings';
import { AppearanceSettings } from './settings/AppearanceSettings';
import { AboutSettings } from './settings/AboutSettings';
import './SettingsModal.css';

/**
 * Available settings tabs. Documents, Storage, Cloud connection, and the shape
 * library manager moved to the first-class Documents surface (JP-218); Settings
 * is now true preferences.
 */
type SettingsTab = 'general' | 'appearance' | 'style-profiles' | 'backup' | 'about';

/**
 * Tab configuration.
 */
interface TabConfig {
  id: SettingsTab;
  label: string;
  icon: React.ComponentType<Record<string, unknown>>;
}

/**
 * Available tabs configuration.
 */
const TABS: TabConfig[] = [
  { id: 'general', label: 'General', icon: Settings },
  { id: 'appearance', label: 'Appearance', icon: SwatchBook },
  { id: 'style-profiles', label: 'Style Profiles', icon: Palette },
  { id: 'backup', label: 'Backup & Restore', icon: Package },
  { id: 'about', label: 'About', icon: Info },
];

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: SettingsTab;
}

export function SettingsModal({ isOpen, onClose, initialTab = 'general' }: SettingsModalProps) {
  // Mounted anew each time it opens, so that it opens on its first tab. Switched to
  // that afterwards, it showed the tab from last time for an instant, and what a
  // backup's restore had to say went with the Backup page as that one closed.
  return isOpen ? <OpenSettings key={initialTab} onClose={onClose} initialTab={initialTab} /> : null;
}

function OpenSettings({ onClose, initialTab }: { onClose: () => void; initialTab: SettingsTab }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);

  // Handle escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // An open select's list takes its own Escape (DSK-93).
      if (e.key === 'Escape' && !isEscapeForMenuAbove(e, null)) {
        onClose();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  // A press that only dismisses an open list leaves the modal open (DSK-93).
  const backdrop = useBackdropDismiss(onClose);

  return (
    <div className="settings-modal-overlay" {...backdrop}>
      <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="settings-modal-header">
          <h2>Settings</h2>
          <div className="settings-modal-header-actions">
            <button className="settings-modal-close" onClick={onClose} aria-label="Close settings">
              <span className="settings-modal-close__glyph" aria-hidden="true">
                ×
              </span>
              Close
            </button>
          </div>
        </div>

        {/* Content area with sidebar */}
        <div className="settings-modal-body">
          {/* Tab sidebar */}
          <nav className="settings-modal-sidebar">
            {TABS.map((tab) => {
              const IconComponent = tab.icon;
              return (
                <button
                  key={tab.id}
                  data-tab={tab.id}
                  className={`settings-tab-btn ${activeTab === tab.id ? 'active' : ''}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <span className="settings-tab-icon">
                    <IconComponent size={18} />
                  </span>
                  <span className="settings-tab-label">{tab.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Tab content */}
          <div className="settings-modal-content">
            {activeTab === 'general' && <GeneralSettings />}
            {activeTab === 'appearance' && <AppearanceSettings />}
            {activeTab === 'style-profiles' && <StyleProfileSettings />}
            {activeTab === 'backup' && <BackupSettings />}
            {activeTab === 'about' && <AboutSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}

export default SettingsModal;
