/**
 * Where messages are, among everything that can be open at once. One said "Remove member" had
 * failed, under the dimmed page of the panel it was about, and was gone before anybody closed
 * the panel. jsdom doesn't paint, so this pins the stylesheets' order; what it looks like was
 * checked in a browser.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The z-index a stylesheet under src/ui gives `selector`. */
function layer(path: string, selector: string): number {
  const css = readFileSync(resolve(process.cwd(), 'src/ui', path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const at = css.indexOf(`${selector} {`);
  expect(at, `no rule for ${selector} in ${path}`).toBeGreaterThanOrEqual(0);
  const zIndex = /z-index:\s*(\d+)/.exec(css.slice(at, css.indexOf('}', at)));
  expect(zIndex, `${selector} has no z-index`).not.toBeNull();
  return Number(zIndex![1]);
}

const messages = layer('NotificationToast.css', '.notification-container');

describe('a message', () => {
  it.each([
    ['the Access and version history panels', 'components/ModalShell.css', '.modal-shell__overlay'],
    ['the account window', 'cloud/CloudSignInModal.css', '.cloud-signin-overlay'],
    ['Settings', 'SettingsModal.css', '.settings-modal-overlay'],
    ['the file viewer', 'FileViewerModal.css', '.file-viewer-overlay'],
  ])('shows over %s', (_, path, selector) => {
    expect(messages).toBeGreaterThan(layer(path, selector));
  });

  it.each([
    ['a question, whose buttons are at the bottom of a phone', 'confirm/ConfirmDialog.css', '.confirm-overlay'],
    ['a select’s list', 'components/RichSelect.css', '.rich-select-content'],
    ['a menu', 'components/DropdownMenu.css', '.dropdown-menu__panel'],
    ['a menu on a phone', 'mobile/MobileSheet.css', '.mobile-sheet-layer'],
  ])('doesn’t cover %s', (_, path, selector) => {
    expect(messages).toBeLessThan(layer(path, selector));
  });

  it('a question is over the dialog that asks it', () => {
    expect(layer('confirm/ConfirmDialog.css', '.confirm-overlay')).toBeGreaterThan(
      layer('components/ModalShell.css', '.modal-shell__overlay'),
    );
  });
});
