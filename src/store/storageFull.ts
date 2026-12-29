/** Whether a write was refused because storage is full. */
export function isStorageFull(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  // Firefox named it differently before it took the standard name.
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22 || code === 1014;
}

/**
 * localStorage for a persisted store that is only an index, or a note: a write
 * that finds no room is left out. zustand writes a store at every change, after
 * making it, so thrown from there a full storage stopped whatever was changing
 * the store halfway. What's in memory goes on; the next write that fits has it.
 */
export const storageThatCanBeFull: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem: (name) => localStorage.getItem(name),
  removeItem: (name) => localStorage.removeItem(name),
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value);
    } catch (error) {
      if (!isStorageFull(error)) throw error;
      console.warn(`[storage] no room to store ${name}:`, error);
    }
  },
};
