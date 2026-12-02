/**
 * Which implementation each platform seam picks (DSK-101).
 *
 * The seams chose the desktop implementation from the build-time
 * `__IS_TAURI__` alone. `bun run tauri:dev` serves a renderer built with the
 * flag on, so opening that dev server in a plain browser ran the desktop
 * implementations outside the Tauri shell, and each crashed on the missing
 * Tauri globals ("reading 'invoke'", "reading 'transformCallback'"). A seam
 * now takes the desktop implementation only in a desktop build running inside
 * the shell: `__IS_TAURI__ && isTauri()`.
 *
 * Vitest exposes `define` values as globals, so a test can stand in for a
 * desktop build by stubbing `__IS_TAURI__`; each seam caches its choice, so
 * the modules are reloaded per test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn().mockResolvedValue(undefined);
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
const tauriHttpFetch = vi.fn().mockResolvedValue(new Response('desktop'));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...args: unknown[]) => tauriHttpFetch(...args) }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isMaximized: () => Promise.resolve(true), setDecorations: () => Promise.resolve() }),
}));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: vi.fn(), readTextFile: vi.fn(), readDir: vi.fn() }));
vi.mock('@tauri-apps/api/path', () => ({ appDataDir: () => Promise.resolve('/data/') }));

const shell = window as unknown as Record<string, unknown>;

beforeEach(() => {
  vi.resetModules();
  invoke.mockClear();
  tauriHttpFetch.mockClear();
  vi.stubGlobal('__IS_TAURI__', true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete shell['__TAURI_INTERNALS__'];
});

describe('a desktop build opened in a plain browser uses the web implementations', () => {
  it('relay requests go through the browser fetch', async () => {
    const browserFetch = vi.fn().mockResolvedValue(new Response('web'));
    vi.stubGlobal('fetch', browserFetch);
    const { relayFetch } = await import('./relayFetch');
    await relayFetch('https://relay.test/api/docs');
    expect(browserFetch).toHaveBeenCalledTimes(1);
    expect(tauriHttpFetch).not.toHaveBeenCalled();
  });

  it('the window has no OS controls, and asking does nothing', async () => {
    const { windowControls } = await import('./window');
    expect(windowControls.isSupported()).toBe(false);
    await expect(windowControls.isMaximized()).resolves.toBe(false);
  });

  it('file drops register without the Tauri bridge', async () => {
    const { fileDrop } = await import('./fileDrop');
    await expect(fileDrop.onFileDrop(() => {})).resolves.toBeTypeOf('function');
  });

  it('links open in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { opener } = await import('./opener');
    await opener.openExternalUrl('https://example.com/');
    expect(open).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('there is no file system', async () => {
    const { getFileSystem } = await import('./fs');
    await expect(getFileSystem()).resolves.toBeNull();
  });
});

describe('inside the Tauri shell, the desktop build uses the desktop implementations', () => {
  beforeEach(() => {
    shell['__TAURI_INTERNALS__'] = {};
  });

  it('relay requests go through the Tauri HTTP plugin', async () => {
    const browserFetch = vi.fn();
    vi.stubGlobal('fetch', browserFetch);
    const { relayFetch } = await import('./relayFetch');
    await relayFetch('https://relay.test/api/docs');
    expect(tauriHttpFetch).toHaveBeenCalledTimes(1);
    expect(browserFetch).not.toHaveBeenCalled();
  });

  it('the window has OS controls', async () => {
    const { windowControls } = await import('./window');
    expect(windowControls.isSupported()).toBe(true);
    await expect(windowControls.isMaximized()).resolves.toBe(true);
  });

  it('links open through the shell', async () => {
    const { opener } = await import('./opener');
    await opener.openExternalUrl('https://example.com/');
    expect(invoke).toHaveBeenCalledWith('open_external_url', { url: 'https://example.com/' });
  });

  it('there is a file system', async () => {
    const { getFileSystem } = await import('./fs');
    await expect(getFileSystem()).resolves.not.toBeNull();
  });
});
