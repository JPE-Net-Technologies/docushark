/**
 * Whether the relay can't be reached for the session that's starting (DSK-318).
 *
 * With a sign-in, a document's views wait for the relay before they follow its
 * Y.Doc. Offline that wait never ended, and what was drawn meanwhile was never
 * captured: it went when the connection came back. So the wait ends, and this
 * device's sync data is taken for what there is, when:
 * - the browser is offline;
 * - an attempt to connect fails;
 * - nothing has come of it for a while.
 *
 * Not when the relay answered and is taking its time, or refused the document:
 * a document it doesn't have is saved over REST, and its sync data may be old.
 */

import { useEffect, useState } from 'react';
import { useConnectionStore } from '../store/connectionStore';

/** How long to wait for a connection that neither opens nor fails. */
export const RELAY_WAIT_MS = 15_000;

/** `waiting`: the views are waiting for the relay. The answer is about this `session` alone. */
export function useRelayOutOfReach(waiting: boolean, session: number): boolean {
  const [givenUpOn, setGivenUpOn] = useState<number | null>(null);
  useEffect(() => {
    if (!waiting) return undefined;
    const giveUp = () => {
      if (useConnectionStore.getState().status !== 'authenticated') setGivenUpOn(session);
    };
    if (!navigator.onLine) giveUp();
    const timer = setTimeout(giveUp, RELAY_WAIT_MS);
    window.addEventListener('offline', giveUp);
    const unsubscribe = useConnectionStore.subscribe((state, before) => {
      if (state.status !== before.status && (state.status === 'error' || state.status === 'disconnected')) giveUp();
    });
    return () => {
      clearTimeout(timer);
      window.removeEventListener('offline', giveUp);
      unsubscribe();
    };
  }, [waiting, session]);
  return waiting && givenUpOn === session;
}
