/**
 * The label colour of an imported shape whose source gives none: Automatic, as
 * a drawn shape has, where there's no fill or it can tell the fill's colour. It
 * can't for a CSS name (`white`, `lightgreen`): it would go by the page behind
 * instead, and write white on white on a dark canvas. Those leave it unset, for
 * the outline's colour.
 */
import { contrastOnFill } from '../../../engine/ContrastResolver';

const NO_FILL = ['', 'none', 'transparent'];

export function importedLabelColor(fill: string | null | undefined): { labelColor?: 'auto' } {
  return NO_FILL.includes(fill ?? '') || contrastOnFill(fill) ? { labelColor: 'auto' } : {};
}
