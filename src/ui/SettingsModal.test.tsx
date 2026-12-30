/** Which tab Settings shows as it opens. Each is mounted only while it's shown. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const mounted = vi.hoisted(() => [] as string[]);
vi.mock('./settings/GeneralSettings', () => ({ GeneralSettings: () => void mounted.push('general') }));
vi.mock('./settings/AppearanceSettings', () => ({ AppearanceSettings: () => void mounted.push('appearance') }));
vi.mock('./settings/BackupSettings', () => ({ BackupSettings: () => void mounted.push('backup') }));

import { SettingsModal, type SettingsModalProps } from './SettingsModal';

const settings = (props: Partial<SettingsModalProps> = {}) => <SettingsModal isOpen onClose={() => {}} {...props} />;
const shown = () => document.querySelector('.settings-tab-btn.active')?.textContent;

afterEach(() => {
  cleanup();
  mounted.length = 0;
});

it('opens on its first tab, and never shows the one from last time', () => {
  const { rerender } = render(settings());
  fireEvent.click(screen.getByRole('button', { name: 'Backup & Restore' }));
  expect(shown()).toBe('Backup & Restore');
  rerender(settings({ isOpen: false }));
  expect(shown()).toBeUndefined();
  mounted.length = 0;
  rerender(settings());
  expect(shown()).toBe('General');
  expect(new Set(mounted)).toEqual(new Set(['general']));
});

it('goes to the tab that’s asked for, also when it’s open', () => {
  const { rerender } = render(settings({ initialTab: 'appearance' }));
  expect(shown()).toBe('Appearance');
  rerender(settings({ initialTab: 'backup' }));
  expect(shown()).toBe('Backup & Restore');
});
