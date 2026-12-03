/**
 * The layout of an ERD entity's text, shared by its renderer, its outline, the
 * anchors on its rows and the fit used when its members are edited (DSK-300).
 * Kept apart from erdShapes.ts, a library loaded on demand, so the Properties
 * panel can fit an entity without loading the whole library.
 */
import { canvasFont } from '../../fonts/canvasFont';
import type { FontMeasurer } from '../label/fontMeasure';

/**
 * ERD entity member (attribute).
 */
export interface ERDEntityMember {
  name: string;
  type: string;
  isPrimaryKey: boolean;
}

/**
 * Custom properties for ERD entity shapes.
 * Includes entity data and table styling options.
 */
export interface ERDEntityCustomProps {
  /** Entity name displayed in the header */
  entityTitle?: string;
  /** List of entity attributes/members */
  members?: ERDEntityMember[];
  /** Whether to show row separator lines (default: true) */
  rowSeparatorEnabled?: boolean;
  /** Color for row separator lines */
  rowSeparatorColor?: string;
  /** Background color for rows */
  rowBackgroundColor?: string;
  /** Alternate background color for zebra-striping */
  rowAlternateColor?: string;
  /** Horizontal padding for attribute text (default: 8) */
  attributePaddingHorizontal?: number;
  /** Vertical padding between attributes (default: 2) */
  attributePaddingVertical?: number;
}

/** A weak entity's inner border sits this far inside its outer one. */
export const WEAK_ENTITY_GAP = 4;
/** The member font at full size, and the smallest before an entity leaves rows out. */
const MEMBER_FONT = 12;
const MIN_MEMBER_FONT = 6;
/** A row is the font's line (×1.4) plus the vertical padding. */
const LINE_FACTOR = 1.4;
/** The header's height: 30, or 35% of an entity shorter than 30 / 0.35. */
const HEADER = 30;
const HEADER_SHARE = 0.35;
/** The body's inset: 5 below the header and 5 above the bottom. */
const BODY_INSET = 10;
/** The title's font size once the header is full height. */
const TITLE_FONT = 14;
/** Room either side of the centred title. */
const TITLE_MARGIN = 10;

/** An entity's header (its title band). */
export const entityHeaderHeight = (height: number) => Math.min(HEADER, height * HEADER_SHARE);

/** The height the member rows share: under the header, inset, and inside a weak entity's inner border. */
export const entityBodyHeight = (height: number, weak: boolean) =>
  height - entityHeaderHeight(height) - BODY_INSET - (weak ? WEAK_ENTITY_GAP : 0);

/**
 * How an entity's members fit its body: the font, the row height, and how many
 * rows are drawn. The font used to be sized from the line alone (`bodyHeight /
 * count × 0.8`), so with the padding the rows outgrew the body: at the default
 * size a fourth member wasn't drawn, and on a squeezed entity the separators
 * ran below the box. Now the font is sized for whole rows, down to
 * MIN_MEMBER_FONT; past that, only the rows that fit are drawn.
 */
export function entityMemberRows(
  bodyHeight: number,
  count: number,
  paddingV: number,
): { fontSize: number; lineHeight: number; shown: number } {
  const fitted = (bodyHeight / count - paddingV * 2) / LINE_FACTOR;
  const fontSize = Math.max(MIN_MEMBER_FONT, Math.min(MEMBER_FONT, fitted));
  const lineHeight = fontSize * LINE_FACTOR + paddingV * 2;
  // A hair of slack: rows that fit exactly mustn't lose one to rounding.
  const shown = Math.max(0, Math.min(count, Math.floor(bodyHeight / lineHeight + 1e-6)));
  return { fontSize, lineHeight, shown };
}

/**
 * The middle of member row `index`, from the shape's centre: where the row's
 * anchors sit, so a connector meets the row it names. They used the row math
 * the renderer had before its rows took the padding into account, and drifted
 * further above their rows the further down the list.
 */
export function entityRowMiddleY(height: number, weak: boolean, count: number, index: number, paddingV: number): number {
  const bodyTop = -height / 2 + entityHeaderHeight(height) + BODY_INSET / 2;
  const { lineHeight } = entityMemberRows(entityBodyHeight(height, weak), count, paddingV);
  return bodyTop + (index + 0.5) * lineHeight;
}

/** The text of a member's row. */
export const entityMemberText = (m: ERDEntityMember) => (m.type ? `${m.name}: ${m.type}` : m.name);

/**
 * The size an entity (or a weak entity) needs to draw every member at the full
 * font, and its longest row and its title without squeezing them; null for any
 * other shape.
 */
export function fitEntityBox(
  shape: { type: string; label?: string; customProperties?: unknown },
  measure: FontMeasurer,
): { width: number; height: number } | null {
  const weak = shape.type === 'erd-weak-entity';
  if (!weak && shape.type !== 'erd-entity') return null;
  const props = (shape.customProperties ?? {}) as ERDEntityCustomProps;
  const members = props.members ?? [];
  const paddingH = props.attributePaddingHorizontal ?? 8;
  const paddingV = props.attributePaddingVertical ?? 2;
  const gap = weak ? WEAK_ENTITY_GAP : 0;
  const title = props.entityTitle || shape.label || (weak ? 'Weak Entity' : 'Entity');
  const family = canvasFont();

  // Tall enough that the body holds every row at the full font. The header is
  // 30 unless the entity is shorter than 30 / 0.35, when it's 35% of it.
  const rest = BODY_INSET + gap + members.length * (MEMBER_FONT * LINE_FACTOR + 2 * paddingV);
  const height = rest + HEADER >= HEADER / HEADER_SHARE ? rest + HEADER : rest / (1 - HEADER_SHARE);

  // Wide enough for the longest row, inset by the padding on both sides, and
  // for the title with a margin either side.
  const rows = members.map((m) => measure(entityMemberText(m), `${MEMBER_FONT}px ${family}`));
  const titleWidth = measure(title, `bold ${TITLE_FONT}px ${family}`);
  const width = Math.max(Math.max(0, ...rows) + 2 * paddingH, titleWidth + 2 * TITLE_MARGIN) + 2 * gap;
  return { width: Math.ceil(width), height: Math.ceil(height) };
}
