/**
 * On a phone the file viewer could leave no way to close it (DSK-288). Full
 * screen was `100vh`, which in mobile Safari and Chrome is the height with the
 * browser's toolbars hidden: while they showed, the modal was taller than its
 * fixed overlay and, centred, put its header and close button above the screen.
 * jsdom can't lay anything out, so this pins the stylesheet contract; the
 * layout itself was checked in a browser.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function css(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8');
}

/** The `<prelude> {…}` block, braces balanced. */
function block(source: string, prelude: string): string {
  const start = source.indexOf(`${prelude} {`);
  expect(start, `no ${prelude} block`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${prelude} block`);
}

/** The declarations of `selector {…}` within `source`. */
function rule(source: string, selector: string): string {
  const at = source.indexOf(`${selector} {`);
  expect(at, `no rule for ${selector}`).toBeGreaterThanOrEqual(0);
  return source.slice(source.indexOf('{', at) + 1, source.indexOf('}', at));
}

const modalCss = css('src/ui/FileViewerModal.css');
const readerCss = css('src/ui/viewers/pdf/PdfReader.css');

describe('the file viewer fits what is visible (DSK-288)', () => {
  it('sits in a fixed overlay over the whole visible area', () => {
    const overlay = rule(modalCss, '.file-viewer-overlay');
    expect(overlay).toMatch(/position:\s*fixed/);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(overlay).toMatch(new RegExp(`${side}:\\s*0;`));
    }
  });

  it('fills that overlay on a phone, rather than 100vh', () => {
    const phone = rule(block(modalCss, '@media (max-width: 768px)'), '.file-viewer-modal');
    expect(phone).toMatch(/height:\s*100%/);
    expect(phone).toMatch(/width:\s*100%/);
    expect(phone).not.toMatch(/vh/);
  });

  it('fills it in immersive reading too', () => {
    const immersive = rule(modalCss, '.file-viewer-overlay--immersive .file-viewer-modal');
    expect(immersive).toMatch(/height:\s*100%/);
    expect(immersive).not.toMatch(/vh/);
  });

  it('is never taller than the overlay on a larger screen', () => {
    expect(rule(modalCss, '.file-viewer-modal')).toMatch(/max-height:\s*calc\(100% - 32px\)/);
  });

  it('has a close button a finger can hit', () => {
    const close = rule(block(modalCss, '@media (pointer: coarse)'), '.file-viewer-close-btn');
    expect(close).toMatch(/width:\s*44px/);
    expect(close).toMatch(/height:\s*44px/);
  });

  it('hides its header in immersive reading, as the hidden attribute asks', () => {
    expect(rule(modalCss, '.file-viewer-header[hidden]')).toMatch(/display:\s*none/);
    expect(modalCss.indexOf('.file-viewer-header[hidden] {')).toBeGreaterThan(modalCss.indexOf('.file-viewer-header {'));
  });

  it('shows the immersive strip, the only way out there, in full on a touch screen', () => {
    expect(rule(block(readerCss, '@media (hover: none)'), '.pdf-reader__immersive-strip')).toMatch(/opacity:\s*1/);
    const button = rule(block(readerCss, '@media (pointer: coarse)'), '.pdf-reader__immersive-strip .pdf-reader__btn');
    expect(button).toMatch(/min-height:\s*44px/);
    expect(readerCss.indexOf('@media (hover: none)')).toBeGreaterThan(readerCss.indexOf('.pdf-reader__immersive-strip {'));
  });
});

/**
 * DSK-291: on a phone the header's buttons drew over the file's icon and title.
 * The title group had no minimum and a zero flex basis, so it never claimed room
 * and the header never wrapped.
 */
describe('the file viewer header fits a phone (DSK-291)', () => {
  it('keeps room for the title, so the buttons wrap instead of covering it', () => {
    expect(rule(modalCss, '.file-viewer-header-info')).toMatch(/min-width:\s*120px/);
  });

  it('goes icon-only on a phone, without the size and type, as the floating panel does', () => {
    const phone = block(modalCss, '@media (max-width: 600px)');
    const hidden = phone.slice(0, phone.indexOf('{', phone.indexOf('.file-viewer-meta')));
    expect(hidden).toMatch(/\.file-viewer-meta,/);
    expect(hidden).toMatch(/\.file-viewer-action-label/);
    expect(rule(phone, '.file-viewer-action-label')).toMatch(/display:\s*none/);
  });
});
