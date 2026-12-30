/**
 * The restore that's running, or how the last one went, apart from the page
 * that shows it: Settings can be closed, and opened again, while it runs.
 */

import { create } from 'zustand';
import type { ArchiveProgress, RestoreOptions, RestoreResult } from './ArchiveTypes';
import { restoreBackup } from './BackupImportService';

interface RestoreRun {
  isRunning: boolean;
  progress: ArchiveProgress | null;
  /** What it did, until the page that says so closes. */
  result: RestoreResult | null;
  /** Why there's no result. */
  error: string | null;
}

const IDLE: RestoreRun = { isRunning: false, progress: null, result: null, error: null };

export const useRestoreRun = create<RestoreRun>(() => IDLE);

/** How many pages show it. */
let pages = 0;

/** A page shows it from now on. Returns what to call when that page closes. */
export function showRestoreRun(): () => void {
  pages += 1;
  return () => {
    pages -= 1;
    // Not at once: React closes a page and opens it again when it checks one in development.
    queueMicrotask(() => {
      if (pages === 0) forgetRestoreRun();
    });
  };
}

/** Whether somebody can see how it goes. */
export const isRestoreRunShown = () => pages > 0;

/** How the last one went is of no use any more. One that runs goes on. */
export function forgetRestoreRun(): void {
  if (!useRestoreRun.getState().isRunning) useRestoreRun.setState(IDLE);
}

/** Restore a backup. Its state says how that goes, and how it went. */
export async function runRestore(file: File, options: RestoreOptions): Promise<RestoreRun> {
  useRestoreRun.setState({ ...IDLE, isRunning: true });
  try {
    const result = await restoreBackup(file, options, (progress) => useRestoreRun.setState({ progress }));
    useRestoreRun.setState({ ...IDLE, result });
  } catch (err) {
    useRestoreRun.setState({ ...IDLE, error: err instanceof Error ? err.message : 'Restore failed' });
  }
  return useRestoreRun.getState();
}
