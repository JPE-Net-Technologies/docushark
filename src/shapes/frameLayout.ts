/**
 * Auto layout and frames (DSK-302). A frame and everything inside it move as
 * one block, and a layout never moves a shape into or out of a frame (the
 * founder's decision, 2026-12-04). Inside means entirely inside (DSK-238).
 *
 * - **Where.** The shapes are arranged inside the smallest frame that holds
 *   them all, or on the page. Arranged inside a frame, the result is moved to
 *   fit in it; when it can't fit, nothing moves.
 * - **Blocks.** There, a shape inside a frame is arranged as that frame (the
 *   outermost one): the frame stands for everything it holds, chosen or not, a
 *   connector to one of those counts as the frame's own, and they move with it
 *   as a drag moves them (a group as its shapes; a locked shape stays). A
 *   shape can't leave its frame, so its frame comes along. A locked frame
 *   stays put, with what it holds.
 * - **A frame and only what it holds** (a marquee around it): what it holds is
 *   arranged inside it.
 * - **On the page,** an arrangement that would put a shape entirely inside a
 *   frame that isn't moving moves clear of the frames.
 *
 * Pure: new centres for the shapes arranged, offsets for what rides along.
 */
import { type Shape, isConnector, isGroup } from './Shape';
import { shapeRegistry } from './ShapeRegistry';
import { frameContents, isFrame } from './frames';
import { frameBody } from './library/frameShape';
import { nearestFree, type Rect } from './canvasLayout';

type Point = { x: number; y: number };

/** Arranges `nodes`, counting a connector's ends by `endpointOf`, around `root` if given. */
export type Arrange = (
  nodes: string[],
  endpointOf: (id: string) => string,
  root: string | undefined,
) => Map<string, Point>;

export interface FramedLayout {
  /** New centres for the shapes arranged. */
  positions: Map<string, Point>;
  /** How far each shape inside a moved frame moves with it. */
  offsets: Map<string, { dx: number; dy: number }>;
}

/** Room kept between an arrangement moved off a frame and the frames around it. */
const CLEARANCE = 24;

const empty = (): FramedLayout => ({ positions: new Map(), offsets: new Map() });

/** As `Box.containsBox`: edges may touch. */
const contains = (outer: Rect, inner: Rect): boolean =>
  outer.minX <= inner.minX && outer.maxX >= inner.maxX && outer.minY <= inner.minY && outer.maxY >= inner.maxY;

const areaOf = (r: Rect) => (r.maxX - r.minX) * (r.maxY - r.minY);

const shift = (r: Rect, dx: number, dy: number): Rect => ({
  minX: r.minX + dx,
  minY: r.minY + dy,
  maxX: r.maxX + dx,
  maxY: r.maxY + dy,
});

const isPinnedDown = (shape: Shape): boolean =>
  shape.locked === true || (shape as { lockedPosition?: boolean }).lockedPosition === true;

export function layoutWithFrames(
  ids: readonly string[],
  shapes: Record<string, Shape>,
  order: readonly string[],
  arrange: Arrange,
  root?: string,
): FramedLayout {
  const chosen = [...new Set(ids)].filter((id) => {
    const shape = shapes[id];
    return shape !== undefined && !isConnector(shape);
  });
  if (chosen.length < 2) return empty();

  const bounds = new Map<string, Rect | null>();
  const boundsOf = (id: string): Rect | null => {
    if (bounds.has(id)) return bounds.get(id)!;
    const shape = shapes[id];
    let out: Rect | null = null;
    if (shape && shapeRegistry.hasHandler(shape.type)) {
      const b = shapeRegistry.getHandler(shape.type).getBounds(shape);
      out = { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
    }
    bounds.set(id, out);
    return out;
  };

  // The page's frames and the area inside each. A frame inside a group isn't
  // one the page holds shapes in (nor is it in a drag), so only the top level.
  const frames = order.filter((id) => isFrame(shapes[id]));
  const room = new Map<string, Rect>();
  for (const id of frames) {
    const b = frameBody(shapes[id] as Shape & { width: number; height: number });
    room.set(id, { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY });
  }
  const area = (frameId: string) => areaOf(room.get(frameId)!);
  const holds = (frameId: string, id: string): boolean => {
    if (frameId === id) return false;
    const b = boundsOf(id);
    return b !== null && contains(room.get(frameId)!, b);
  };

  /** The smallest frame, not one of `members`, that holds every one of them. */
  const smallestHolding = (members: readonly string[]): string | null => {
    const among = new Set(members);
    let best: string | null = null;
    for (const f of frames) {
      if (among.has(f) || !members.every((id) => holds(f, id))) continue;
      if (best === null || area(f) < area(best)) best = f;
    }
    return best;
  };

  /** What each member is arranged as: the outermost frame holding it inside `world`, else itself. */
  const representatives = (members: readonly string[], world: string | null): Map<string, string> => {
    const out = new Map<string, string>();
    for (const id of members) {
      let rep = id;
      for (const f of frames) {
        if (f === world || !holds(f, id)) continue;
        if (world !== null && !holds(world, f)) continue;
        if (rep === id || area(f) > area(rep)) rep = f;
      }
      out.set(id, rep);
    }
    return out;
  };

  let world = smallestHolding(chosen);
  let reps = representatives(chosen, world);
  let nodes = [...new Set(reps.values())];
  // A frame and only what it holds: arrange what it holds, inside it.
  const only = nodes.length === 1 ? nodes[0]! : null;
  if (only !== null && isFrame(shapes[only]) && chosen.length > 1) {
    world = only;
    reps = representatives(
      chosen.filter((id) => id !== only),
      world,
    );
    nodes = [...new Set(reps.values())];
  }
  // A locked frame stays put, and so does what it holds.
  nodes = nodes.filter((id) => !(isFrame(shapes[id]) && isPinnedDown(shapes[id]!)));
  if (nodes.length < 2) return empty();
  const nodeSet = new Set(nodes);

  // The frames arranged as blocks, and what each carries. Blocks don't hold
  // one another (an outer frame would stand for both), so each rider has one.
  const blocks = nodes.filter((id) => isFrame(shapes[id]));
  const blockOf = new Map<string, string>();
  for (const f of [...blocks].sort((a, b) => area(b) - area(a))) {
    for (const id of frameContents(shapes[f]!, shapes, order)) if (!blockOf.has(id)) blockOf.set(id, f);
  }
  const endpointOf = (id: string): string => {
    if (nodeSet.has(id)) return id;
    const held = blockOf.get(id);
    if (held !== undefined) return held;
    // A group's child (groups' children aren't on the top level): the block holding it.
    let best: string | undefined;
    for (const f of blocks) if (holds(f, id) && (best === undefined || area(f) > area(best))) best = f;
    return best ?? id;
  };

  const hub = root === undefined ? undefined : (reps.get(root) ?? endpointOf(root));
  let laid = arrange(nodes, endpointOf, hub !== undefined && nodeSet.has(hub) ? hub : undefined);
  if (laid.size === 0) return empty();

  /** Where node `id` would sit with its centre at `p`. */
  const boxAt = (id: string, p: Point): Rect | null => {
    const b = boundsOf(id);
    const shape = shapes[id]!;
    return b && shift(b, p.x - shape.x, p.y - shape.y);
  };
  const union = (placed: Map<string, Point>): Rect | null => {
    let out: Rect | null = null;
    for (const [id, p] of placed) {
      const r = boxAt(id, p);
      if (!r) continue;
      out = out
        ? {
            minX: Math.min(out.minX, r.minX),
            minY: Math.min(out.minY, r.minY),
            maxX: Math.max(out.maxX, r.maxX),
            maxY: Math.max(out.maxY, r.maxY),
          }
        : r;
    }
    return out;
  };
  const moved = (placed: Map<string, Point>, dx: number, dy: number) =>
    new Map([...placed].map(([id, p]) => [id, { x: p.x + dx, y: p.y + dy }] as const));

  if (world !== null) {
    // Inside a frame: the arrangement fits in it, or nothing moves.
    const inside = room.get(world)!;
    const all = union(laid);
    if (!all) return empty();
    if (all.maxX - all.minX > inside.maxX - inside.minX || all.maxY - all.minY > inside.maxY - inside.minY) return empty();
    const dx = all.minX < inside.minX ? inside.minX - all.minX : all.maxX > inside.maxX ? inside.maxX - all.maxX : 0;
    const dy = all.minY < inside.minY ? inside.minY - all.minY : all.maxY > inside.maxY ? inside.maxY - all.maxY : 0;
    if (dx !== 0 || dy !== 0) laid = moved(laid, dx, dy);
  } else {
    // On the page: nothing may end up inside a frame that stays where it is.
    const still = frames.filter((f) => !nodeSet.has(f) && !blockOf.has(f));
    const swallowed = [...laid].some(([id, p]) => {
      const r = boxAt(id, p);
      return r !== null && still.some((f) => contains(room.get(f)!, r));
    });
    const all = swallowed ? union(laid) : null;
    if (all) {
      const obstacles = still.map(boundsOf).filter((r): r is Rect => r !== null);
      const { dx, dy } = nearestFree(all, obstacles, CLEARANCE);
      laid = moved(laid, dx, dy);
    }
  }

  const out = empty();
  for (const [id, p] of laid) {
    out.positions.set(id, p);
    const shape = shapes[id]!;
    const dx = p.x - shape.x;
    const dy = p.y - shape.y;
    if (!isFrame(shape) || (dx === 0 && dy === 0)) continue;
    // What it holds moves with it, as a drag moves it: a group as its shapes,
    // and a locked shape, or one whose position is locked, stays put.
    const carry = (rider: string) => {
      const s = shapes[rider];
      if (!s || out.offsets.has(rider)) return;
      if (isGroup(s)) {
        s.childIds.forEach(carry);
        return;
      }
      if (isPinnedDown(s)) return;
      out.offsets.set(rider, { dx, dy });
    };
    for (const [rider, block] of blockOf) if (block === id) carry(rider);
  }
  return out;
}
