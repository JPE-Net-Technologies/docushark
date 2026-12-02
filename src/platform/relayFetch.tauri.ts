/**
 * Tauri implementation of {@link relayFetch}. Routes relay HTTP through the
 * reqwest-backed `@tauri-apps/plugin-http` `fetch` instead of the webview's own
 * `fetch` (WebKitGTK/libsoup), which throttles large request bodies to
 * 15–80 KB/s (JP-127). This module is only imported in the desktop build
 * (gated by `__IS_TAURI__` in `./relayFetch`).
 *
 * Requires the `http:default` capability scoped to the relay origins in
 * `src-tauri/capabilities/default.json`.
 */

import { fetch as tauriHttpFetch } from '@tauri-apps/plugin-http';

export function createTauriRelayFetch(): typeof fetch {
  // The plugin's fetch is web-fetch-compatible (method / headers / body /
  // AbortSignal) but moves bytes through Rust/reqwest. Cast through `unknown`
  // because its signature carries extra `ClientOptions` beyond the DOM `fetch`.
  const pluginFetch = tauriHttpFetch as unknown as typeof fetch;
  return (async (input, init) => {
    try {
      return await pluginFetch(input, init);
    } catch (error) {
      throw asNetworkError(error);
    }
  }) as typeof fetch;
}

/**
 * The plugin rejects a network failure with the Rust error, often as a bare
 * string; the web's `fetch` rejects with a `TypeError`. Callers tell a network
 * failure apart by that contract (DSK-33), so the desktop meets it too. An
 * abort keeps its own error.
 */
export function asNetworkError(error: unknown): unknown {
  if (error instanceof TypeError) return error;
  if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError') return error;
  const message =
    typeof error === 'string' ? error : error instanceof Error ? error.message : 'Network request failed';
  return new TypeError(message);
}
