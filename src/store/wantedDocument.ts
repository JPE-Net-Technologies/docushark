/**
 * The document that was asked for last, while it's being fetched. Only that one
 * opens when it comes: not one that was clicked before it, and none at all once
 * somebody has opened or begun another one.
 */
export interface Wish {
  readonly docId: string;
  /** How many requests for it are under way: a second click sends another one. */
  requests: number;
}

let wish: Wish | null = null;

export function want(docId: string): Wish {
  if (wish?.docId !== docId) wish = { docId, requests: 0 };
  return wish;
}

export const isWanted = (asked: Wish): boolean => wish === asked;

export function wantNone(): void {
  wish = null;
}
