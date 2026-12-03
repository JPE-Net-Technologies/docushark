/**
 * Seen agent changes (DSK-14): selecting a shape marks its latest agent write
 * seen on this device, and so does an agent changing a shape that's selected.
 * Real stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackAgentSeen } from './trackAgentSeen';
import { useAgentSeenStore } from '../store/agentSeenStore';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import type { RectangleShape, Shape } from '../shapes/Shape';

const NOW = Date.parse('2026-12-03T12:00:00Z');

function rect(id: string, at?: number): Shape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
    locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
    ...(at === undefined ? {} : { provenance: { source: 'mcp', at } }),
  } as RectangleShape;
}
const seen = () => useAgentSeenStore.getState().seen;

let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  useAgentSeenStore.setState({ seen: {} });
  useSessionStore.getState().clearSelection();
  useDocumentStore.setState({ shapes: { agent: rect('agent', NOW - 1000), mine: rect('mine') }, shapeOrder: ['agent', 'mine'] });
  stop = trackAgentSeen();
});

afterEach(() => {
  stop();
  useDocumentStore.setState({ shapes: {}, shapeOrder: [] });
  vi.useRealTimers();
});

describe('trackAgentSeen', () => {
  it("marks an agent's change seen when its shape is selected, and nothing for a person's shape", () => {
    useSessionStore.getState().select(['mine']);
    expect(seen()).toEqual({});
    useSessionStore.getState().select(['agent', 'mine']);
    expect(seen()).toEqual({ agent: NOW - 1000 });
  });

  it('marks a new agent change to a selected shape seen as it arrives', () => {
    useSessionStore.getState().select(['agent']);
    useDocumentStore.setState({ shapes: { ...useDocumentStore.getState().shapes, agent: rect('agent', NOW) } });
    expect(seen()).toEqual({ agent: NOW });
  });

  it("leaves an agent's change to a shape that isn't selected unseen", () => {
    useSessionStore.getState().select(['mine']);
    useDocumentStore.setState({ shapes: { ...useDocumentStore.getState().shapes, agent: rect('agent', NOW) } });
    expect(seen()).toEqual({});
  });

  it('marks what was selected when tracking starts', () => {
    stop();
    useSessionStore.getState().select(['agent']);
    expect(seen()).toEqual({});
    stop = trackAgentSeen();
    expect(seen()).toEqual({ agent: NOW - 1000 });
  });

  it('stops when told to', () => {
    stop();
    useSessionStore.getState().select(['agent']);
    expect(seen()).toEqual({});
    stop = () => {};
  });

  it('saves only when something new is seen, not on every change to a selected shape', () => {
    useSessionStore.getState().select(['agent']);
    const saves = vi.spyOn(Storage.prototype, 'setItem');
    // A drag: the selected shape changes every frame; its agent write is already seen.
    for (let x = 1; x <= 5; x++) {
      useDocumentStore.getState().updateShape('agent', { x });
    }
    expect(saves).not.toHaveBeenCalled();
    saves.mockRestore();
  });
});

describe('agentSeenStore', () => {
  it('keeps the latest write seen, and forgets writes well past the highlight window', () => {
    const { markSeen } = useAgentSeenStore.getState();
    markSeen('old', NOW - 30 * 60 * 1000);
    markSeen('a', NOW);
    markSeen('a', NOW - 5000);
    expect(seen()).toEqual({ a: NOW });
    expect(JSON.parse(localStorage.getItem('docushark-agent-seen')!).state.seen).toEqual({ a: NOW });
  });
});
