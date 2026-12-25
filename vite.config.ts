/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'child_process';
import path from 'path';
import pkg from './package.json';

// Tauri sets TAURI_ENV_PLATFORM (and the older TAURI_PLATFORM) when it invokes
// the renderer build via its beforeBuildCommand. Desktop uses the Tauri updater,
// not a service worker, so the PWA plugin is disabled for those builds.
const isTauriBuild =
  process.env.TAURI_ENV_PLATFORM != null || process.env.TAURI_PLATFORM != null;

// Build identity (JP-327). `__APP_VERSION__` is the package semver; the short
// git SHA pins which build it actually is (shown in Settings → About). Prefer a
// local `git` read, fall back to CI's GITHUB_SHA, then "unknown" — never fail
// the build over missing VCS metadata.
const gitSha = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return (process.env.GITHUB_SHA ?? '').slice(0, 12) || 'unknown';
  }
})();
const buildTime = new Date().toISOString();

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // Web-only: no SW in the Tauri renderer. When disabled the plugin still
      // exports a no-op `virtual:pwa-register`, so registerPwa() is safe to call
      // unconditionally from main.tsx.
      disable: isTauriBuild,
      // Soft update: surface a "new version — Reload" prompt rather than
      // skipWaiting, so a live collab session is never yanked mid-edit.
      registerType: 'prompt',
      // Never run the SW in `bun run dev`.
      devOptions: { enabled: false },
      includeAssets: ['favicon-32x32.png', 'favicon-16x16.png', 'apple-touch-icon.png'],
      manifest: {
        name: 'DocuShark',
        short_name: 'DocuShark',
        // Positioning, not feature list: DocuShark is a document hub — prose, a
        // real drawing canvas and files in one place — not the "diagramming and
        // whiteboard editor" this said when the product was only the canvas.
        description:
          'Prose, a real drawing canvas, and your files — in one document.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        // Brand surfaces (JP-481). These were '#ffffff' and Material blue
        // '#2196f3' — predating the palette entirely, so an installed PWA
        // opened on a blue splash and a pure-white background while the app
        // itself is warm paper. Matches the light `--bg-primary` and the
        // `theme-color` meta in index.html, which themeStore then tracks at
        // runtime.
        background_color: '#f9f6ee',
        theme_color: '#f9f6ee',
        icons: [
          { src: '/icon-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: '/icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // Precache the executable app shell + fonts only. The main chunk is
        // ~2 MB pre code-splitting (JP-99); raise the cap so the shell
        // precaches now. The icon-library SVG/PNG sets and nspell dictionaries
        // are on-demand features (loaded on first use), not shell — excluding
        // them keeps the install slim; they're fetched from network when used.
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        // .mjs covers the pdf.js worker (emitted as pdf.worker.min.mjs, ~1.2 MB)
        // so offline PDF rendering in the installed PWA doesn't stall on a
        // network fetch for the worker.
        // Fonts (DSK-246): every document font's WOFF2, so documents render
        // offline, and the default family's TTFs (Inter, plus JetBrains Mono's
        // regular for code), so a default document exports a PDF offline. The
        // interface's InterVariable and other families' TTFs are cached at
        // first use instead (runtimeCaching below).
        globPatterns: [
          '**/*.{js,mjs,css,html,woff,woff2}',
          'assets/Inter-*.ttf',
          'assets/JetBrainsMono-Regular-*.ttf',
        ],
        globIgnores: ['**/dictionaries/**', '**/icons/**', '**/InterVariable-*.woff2'],
        // Purge precache entries from prior builds when the new SW activates, so
        // a stale tab can't keep serving (or 404-ing on) old hashed chunks after
        // a deploy. Pairs with the `vite:preloadError` reload in registerPwa.ts.
        cleanupOutdatedCaches: true,
        // SPA fallback, but never serve relay/control-plane routes — or the
        // on-demand static asset dirs (icons, dictionaries) — the SPA shell.
        // Returning index.html for `/icons/*.json` makes the icon loader parse
        // HTML as JSON ("Unexpected token '<'") and the category silently empty
        // (JP-325 #2/#12); let those fall through to the network 404 instead.
        // Nor a published link: its document needs the network anyway, and the
        // reader gets the current version, not one this browser stored earlier.
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [
          /^\/d\//,
          /^\/api/,
          /^\/oembed/,
          /^\/\.well-known/,
          /^\/icons\//,
          /^\/dictionaries\//,
        ],
        // Doc data syncs over WebSocket (which SWs can't intercept) and REST to
        // the relay; we deliberately add no runtime caching for those.
        runtimeCaching: [
          {
            // Font files not precached, kept once fetched. Their names carry a
            // content hash, so a cached copy is never stale.
            urlPattern: ({ url }) => /\/assets\/[^/]+\.(?:ttf|woff2)$/.test(url.pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'docushark-fonts', expiration: { maxEntries: 40 } },
          },
          {
            // The built-in spell-checker's dictionary (DSK-92): kept once
            // fetched, so the installed app checks spelling offline. Its names
            // carry no hash, so a newer copy is fetched in the background.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/dictionaries/'),
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'docushark-dictionaries', expiration: { maxEntries: 10 } },
          },
        ],
      },
    }),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __GIT_SHA__: JSON.stringify(gitSha),
    __BUILD_TIME__: JSON.stringify(buildTime),
    // Build-time platform flag for tree-shaking Tauri impls out of PWA
    // bundles. Tauri sets TAURI_ENV_PLATFORM (and the older TAURI_PLATFORM)
    // when invoking the renderer build; treat either as desktop.
    __IS_TAURI__: JSON.stringify(isTauriBuild),
  },
  server: {
    watch: {
      ignored: ['**/src-tauri/target/**', '**/docs-site/**', '**/NEW-ICONS/**', '**/dist/**'],
    },
    // JP-464: in production the share surfaces (`/api/share/*`) are served on
    // THIS origin by an edge worker route in front of the deployed PWA. In dev
    // the control plane runs on :3000, so proxy the same paths there — the
    // guest code stays origin-relative in both worlds. Dev-only by nature
    // (build output has no dev server).
    proxy: {
      '/api/share': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Main chunk is ~950 KB after JP-99 code-splitting (down from ~2.1 MB);
    // the heavy features (tiptap editor, PDF export/jspdf, katex, nspell) now
    // load on demand. Budget at 1 MB so a regression that pulls a big dep back
    // into the entry graph re-triggers the warning. (Font data chunks ~550 KB
    // sit comfortably under this.)
    chunkSizeWarningLimit: 1000,
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // Tiptap's bubble menu (reached through @tiptap/react) imports tippy.js's
    // default export; left to Node, it gets tippy's CommonJS build, whose
    // default is the whole exports object ("tippy is not a function"). Run the
    // chain through Vite, as the app does.
    server: { deps: { inline: ['@tiptap/react', '@tiptap/extension-bubble-menu', 'tippy.js'] } },
  },
});
