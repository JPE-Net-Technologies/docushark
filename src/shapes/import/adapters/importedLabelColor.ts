/**
 * The label colour of an imported shape whose source gives none: Automatic, as
 * a drawn shape has, where it can tell the fill's colour. It can't for a CSS
 * name (`white`, `lightgreen`): it would go by the page behind instead, and
 * write white on white on a dark canvas. Those keep the default dark label.
 */
import { contrastOnFill } from '../../../engine/ContrastResolver';

export function importedLabelColor(fill: string | null | undefined): { labelColor?: 'auto' } {
  return !fill || contrastOnFill(fill) ? { labelColor: 'auto' } : {};
}
