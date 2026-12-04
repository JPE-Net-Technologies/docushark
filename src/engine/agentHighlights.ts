/**
 * Highlights on shapes an agent just changed (DSK-14, shapes). The relay stamps
 * every shape an MCP agent writes with its write time (`agentWriteAt`). The
 * canvas outlines such a shape until someone here sees it, and tags each batch
 * of changes "Agent": the highlight fades out over AGENT_HIGHLIGHT_MS, and
 * selecting the shape (which any edit starts with) marks that write seen on
 * this device (`trackAgentSeen`). A later write highlights it again. Drawn on
 * the canvas only, never in an export.
 */
import type { Box } from '../math/Box';
import type { ConnectorShape, Shape } from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { resolveConnectorPoints } from '../shapes/Connector';
import { agentWriteAt } from '../shapes/provenance';

/** How long an unseen agent change stays highlighted, fading out. */
export const AGENT_HIGHLIGHT_MS = 10 * 60 * 1000;

/** How often an idle canvas redraws while a highlight fades: 20 steps over the window. */
export const AGENT_FADE_STEP_MS = AGENT_HIGHLIGHT_MS / 20;

/** The highlight's colour: violet, apart from the selection's blue. */
export const AGENT_HIGHLIGHT_COLOR = '#8b5cf6';

/** The tag's colour: a darker violet, so its small white text reads (5.7:1). */
export const AGENT_TAG_COLOR = '#7c3aed';

/** Changes an agent made together: each written within this long of the one before. */
export const AGENT_BATCH_GAP_MS = 1000;

/**
 * How strongly to highlight `shape` at `now`: 1 just after an agent wrote it,
 * fading to 0 over AGENT_HIGHLIGHT_MS; 0 for a shape no agent wrote, or whose
 * latest agent write was seen (`seenAt`, the time of the write seen).
 */
export function agentHighlightAlpha(shape: object, now: number, seenAt: number | undefined): number {
  const at = agentWriteAt(shape);
  return at === null ? 0 : fadeAlpha(at, now, seenAt);
}

/**
 * How strongly to highlight an agent write made at `at`, at `now`: 1 just
 * after, fading to 0 over AGENT_HIGHLIGHT_MS; 0 once seen (`seenAt`, the time
 * of the write seen). Shapes and prose blocks fade alike.
 */
export function fadeAlpha(at: number, now: number, seenAt: number | undefined): number {
  if (seenAt !== undefined && seenAt >= at) return 0;
  // The relay's clock ahead of ours counts as just now.
  const age = Math.max(0, now - at);
  return age >= AGENT_HIGHLIGHT_MS ? 0 : 1 - age / AGENT_HIGHLIGHT_MS;
}

export interface AgentHighlight {
  shape: Shape;
  alpha: number;
  /** When the agent wrote the shape. */
  at: number;
}

/**
 * The shapes to highlight, and how strongly. A hidden shape isn't drawn, and a
 * selected one is being looked at, so neither is highlighted.
 */
export function activeAgentHighlights(
  shapes: Record<string, Shape>,
  selected: ReadonlySet<string>,
  now: number,
  seen: Readonly<Record<string, number>>,
): AgentHighlight[] {
  const active: AgentHighlight[] = [];
  for (const id in shapes) {
    const shape = shapes[id]!;
    if (!shape.visible || selected.has(id)) continue;
    const alpha = agentHighlightAlpha(shape, now, seen[id]);
    if (alpha > 0) active.push({ shape, alpha, at: agentWriteAt(shape)! });
  }
  return active;
}

/**
 * How long until an idle canvas should draw `highlights` again: the next fade
 * step, or sooner when one runs out before it; null when there's none.
 */
export function nextAgentHighlightRedraw(highlights: readonly AgentHighlight[]): number | null {
  if (highlights.length === 0) return null;
  let soonest = AGENT_FADE_STEP_MS;
  for (const { alpha } of highlights) {
    // Time left before this one disappears; alpha is above 0, so this is too.
    soonest = Math.min(soonest, alpha * AGENT_HIGHLIGHT_MS);
  }
  // Rounded up: at least 1 ms, never a timer that spins.
  return Math.ceil(soonest);
}

/** The bounds of a shape this build can measure, or null. */
function boundsOf(shape: Shape): Box | null {
  if (!shapeRegistry.hasHandler(shape.type)) return null;
  try {
    return shapeRegistry.getHandler(shape.type).getBounds(shape);
  } catch {
    return null;
  }
}

/**
 * The highlights that carry the "Agent" tag: one per batch of changes an agent
 * made together (such as a generated diagram), on the shape nearest the batch's
 * top-left, so a diagram's worth of changes isn't covered in tags. Connectors,
 * and shapes this build can't measure, carry none.
 */
export function agentTagged(highlights: readonly AgentHighlight[]): AgentHighlight[] {
  const taggable = highlights
    .filter((h) => h.shape.type !== 'connector')
    .map((h) => ({ h, box: boundsOf(h.shape) }))
    .filter((t): t is { h: AgentHighlight; box: Box } => t.box !== null)
    .sort((a, b) => a.h.at - b.h.at);
  const tagged: AgentHighlight[] = [];
  let best: { h: AgentHighlight; corner: number } | null = null;
  let last = -Infinity;
  for (const { h, box } of taggable) {
    if (best && h.at - last > AGENT_BATCH_GAP_MS) {
      tagged.push(best.h);
      best = null;
    }
    last = h.at;
    const corner = box.minX + box.minY;
    if (!best || corner < best.corner) best = { h, corner };
  }
  if (best) tagged.push(best.h);
  return tagged;
}

/** How far outside a shape its highlight runs, in screen pixels. */
const OUTLINE_GAP_PX = 6;

/**
 * Draw one highlight in world space: a soft outline a little outside the shape
 * (a wide translucent stroke along a connector), sized for the screen at
 * `zoom`. A shape this build can't measure goes without.
 */
export function drawAgentOutline(ctx: CanvasRenderingContext2D, shape: Shape, alpha: number, zoom: number): void {
  if (shape.type === 'connector') {
    const points = resolveConnectorPoints(shape as ConnectorShape);
    if (points.length < 2) return;
    ctx.save();
    ctx.globalAlpha = alpha * 0.35;
    ctx.strokeStyle = AGENT_HIGHLIGHT_COLOR;
    ctx.lineWidth = 8 / zoom;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(points[0]!.x, points[0]!.y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i]!.x, points[i]!.y);
    ctx.stroke();
    ctx.restore();
    return;
  }
  const bounds = boundsOf(shape);
  if (!bounds) return;
  const pad = OUTLINE_GAP_PX / zoom;
  const x = bounds.minX - pad;
  const y = bounds.minY - pad;
  const w = bounds.width + 2 * pad;
  const h = bounds.height + 2 * pad;
  ctx.save();
  ctx.fillStyle = AGENT_HIGHLIGHT_COLOR;
  ctx.strokeStyle = AGENT_HIGHLIGHT_COLOR;
  ctx.setLineDash([]);
  ctx.globalAlpha = alpha * 0.08;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = alpha;
  ctx.lineWidth = 2 / zoom;
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

/**
 * Draw the "Agent" tag in world space, above the top-left corner of `shape`'s
 * outline: 10px text on the screen whatever the zoom.
 */
export function drawAgentTag(ctx: CanvasRenderingContext2D, shape: Shape, alpha: number, zoom: number): void {
  const bounds = boundsOf(shape);
  if (!bounds) return;
  const pad = OUTLINE_GAP_PX / zoom;
  const x = bounds.minX - pad;
  const y = bounds.minY - pad;
  ctx.save();
  ctx.globalAlpha = alpha;
  const fontSize = 10 / zoom;
  ctx.font = `600 ${fontSize}px sans-serif`;
  const label = 'Agent';
  const tagW = ctx.measureText(label).width + 8 / zoom;
  const tagH = fontSize + 6 / zoom;
  ctx.fillStyle = AGENT_TAG_COLOR;
  ctx.fillRect(x, y - tagH, tagW, tagH);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 4 / zoom, y - tagH / 2);
  ctx.restore();
}
