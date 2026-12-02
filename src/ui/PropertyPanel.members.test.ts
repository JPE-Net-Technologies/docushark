/**
 * The class and entity editors fit the Properties panel (Shape Library
 * Quality Review, the Properties editors).
 *
 * - A UML member row needs about 236px and an ERD row about 196px, more than
 *   the list gets in the 240px default panel. The rows ran past the panel's
 *   edge, and their section scrolled sideways under a focused field, hiding
 *   the grip and visibility control (or the ERD remove button). They wrap now.
 * - The Opacity slider couldn't shrink below a range input's intrinsic width,
 *   so its row ran past the edge and the value was cut off.
 * - A captioned text field stacked its caption over the field, so the form
 *   grid's label basis became the caption's height: a 56px gap under "Name".
 *   It sits on the grid now, caption beside field.
 *
 * jsdom lays nothing out, so the layout is held by a contract on the CSS.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/ui/PropertyPanel.css'), 'utf8');

/** The declarations of the rule whose selector list is exactly `selector` (outside any at-rule). */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const blocks = [...css.matchAll(new RegExp(`(?:^|\\})\\s*(?:\\/\\*[\\s\\S]*?\\*\\/\\s*)?${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
  return blocks.map((m) => m[1]).join('\n');
}

describe('member rows wrap instead of running past the panel', () => {
  it('UML and ERD rows wrap', () => {
    expect(rule('.uml-member-row,\n.erd-member-row')).toMatch(/flex-wrap:\s*wrap/);
  });

  it('the name and type keep a basis at their minimum width, so the row breaks before them', () => {
    expect(rule('.uml-member-name')).toMatch(/flex:\s*2 1 64px/);
    expect(rule('.erd-member-name')).toMatch(/flex:\s*1 1 64px/);
    expect(rule('.uml-member-type,\n.erd-member-type')).toMatch(/flex:\s*1 1 56px/);
  });
});

describe('a slider row fits the panel', () => {
  it('lets the slider shrink below a range input\'s intrinsic width', () => {
    expect(rule('.compact-slider')).toMatch(/min-width:\s*0/);
  });
});

describe('a captioned text field sits on the form grid', () => {
  it('puts its caption beside the field', () => {
    const row = rule('.property-section-body .compact-string-row');
    expect(row).toMatch(/flex-direction:\s*row/);
    expect(row).toMatch(/align-items:\s*center/);
  });

  it('lets the field run to the right edge', () => {
    expect(rule('.property-section-body .compact-string-row .property-text-input')).toMatch(/flex:\s*1 1 auto/);
  });
});
