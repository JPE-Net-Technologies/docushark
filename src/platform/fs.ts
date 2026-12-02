/**
 * `platform.fs` — native filesystem access. Backed by `@tauri-apps/plugin-fs`
 * + `@tauri-apps/api/path` on desktop; **null on web**.
 *
 * The current consumers (relay-document disk cache, atomic crash-safe writes,
 * the team-document migration) are inherently desktop features — on the PWA
 * they short-circuit to "file system not available," exactly as they did when
 * they called the Tauri plugins directly. A web implementation (OPFS /
 * File System Access API) belongs with the PWA document-storage work and is
 * intentionally out of scope here; `getFileSystem()` returns `null` on web and
 * callers treat that as unavailable.
 */

import { isTauri } from './runtime';

/** A directory entry from {@link FileSystem.readDir}. */
export interface FileSystemDirEntry {
  name: string;
}

/** The subset of the Tauri fs/path surface the app relies on. */
export interface FileSystem {
  exists(path: string): Promise<boolean>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  readTextFile(path: string): Promise<string>;
  writeTextFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: Uint8Array): Promise<void>;
  readDir(path: string): Promise<FileSystemDirEntry[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Absolute path of the app-data directory (trailing separator included). */
  appDataDir(): Promise<string>;
}

let cached: Promise<FileSystem | null> | null = null;

/**
 * Resolve the platform filesystem, or `null` when none is available (web).
 * The impl is cached after the first call.
 */
export function getFileSystem(): Promise<FileSystem | null> {
  if (!cached) {
    // A desktop build (`__IS_TAURI__`, a build-time literal, so the PWA bundle
    // drops this branch and its `@tauri-apps` import) running inside the Tauri
    // shell. A desktop dev build opened in a plain browser has the flag but no
    // shell, and gets the web implementation (DSK-101).
    cached = __IS_TAURI__ && isTauri()
      ? import('./fs.tauri').then((m) => m.createTauriFileSystem())
      : Promise.resolve(null);
  }
  return cached;
}
