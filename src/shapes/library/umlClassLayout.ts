/**
 * The layout of a UML class box: class, interface, abstract class and
 * enumeration (DSK-300). A header (a stereotype, then the name), then one
 * compartment per member list, each as tall as its rows. Spare height is shared
 * evenly between the compartments; a box smaller than its content scales
 * everything down, so no row is dropped. One layout serves the renderer, the
 * dividers in the outline and the fit used when members are edited, so they
 * can't drift apart.
 *
 * It replaces equal thirds (a class) and fixed halves (an interface), which
 * clipped long member lists and dropped rows without a sign. An abstract class
 * draws its methods, which it never did, in a compartment of their own.
 */
import { canvasFont } from '../../fonts/canvasFont';
import type { FontMeasurer } from '../label/fontMeasure';

/** A class member (attribute or method) as the class editor stores it. */
export interface UMLClassMember {
  /** Member name (including parameters for methods) */
  name: string;
  /** Return type or data type */
  type: string;
  /** Visibility: + public, - private, # protected, ~ package */
  visibility: '+' | '-' | '#' | '~';
  /** True if this is a static member (drawn underlined) */
  isStatic: boolean;
}

/** One row of a compartment: its text, and whether it's underlined (a static member). */
export interface ClassRow {
  text: string;
  underline: boolean;
}

/** What a class box shows. */
export interface ClassBoxContent {
  /** Drawn above the name as «stereotype». */
  stereotype?: string;
  /** A divider between the stereotype and the name (interface, abstract class, enumeration). */
  stereotypeDivider: boolean;
  name: string;
  /** An abstract class's name is italic. */
  italicName: boolean;
  /** The compartments under the header, top to bottom. */
  sections: ClassRow[][];
}

/** Font sizes at full scale. */
export const CLASS_NAME_FONT = 14;
export const CLASS_MEMBER_FONT = 11;
const LINE_FACTOR = 1.3;
/** Inset above and below a compartment's rows. */
const PAD = 5;
/** Left and right inset of a member row. */
export const CLASS_ROW_INSET = 6;
/** Room either side of the name and the stereotype, which are centred. */
const TITLE_MARGIN = 10;
/** An empty compartment's height. */
const EMPTY_SECTION = 16;
/** The stereotype band and the name band under it; the name band alone. */
const STEREOTYPE_BAND = 20;
const NAME_BAND_UNDER_STEREOTYPE = 25;
const NAME_BAND = 30;

export interface ClassBoxLayout {
  /** 1 at full size; below 1 when the box is smaller than its content. */
  scale: number;
  nameFont: number;
  memberFont: number;
  lineHeight: number;
  /** Offsets from the box's top: the middles of the stereotype and the name. */
  stereotypeY: number | null;
  nameY: number;
  /** Where the divider under the stereotype runs, if there is one. */
  stereotypeDividerY: number | null;
  /** Each compartment's top and height. */
  sections: Array<{ top: number; height: number }>;
}

const memberLine = (m: UMLClassMember) => `${m.visibility} ${m.name}${m.type ? `: ${m.type}` : ''}`;
const rowsOf = (members: UMLClassMember[] | undefined): ClassRow[] =>
  (members ?? []).map((m) => ({ text: memberLine(m), underline: m.isStatic }));

/** What a class-family shape shows, by its type; null for any other shape. */
export function classContentOf(shape: { type: string; label?: string; customProperties?: unknown }): ClassBoxContent | null {
  const props = (shape.customProperties ?? {}) as {
    className?: string;
    attributes?: UMLClassMember[];
    methods?: UMLClassMember[];
    stereotype?: string;
    values?: string[];
  };
  const name = (fallback: string) => props.className || shape.label || fallback;
  const members = [rowsOf(props.attributes), rowsOf(props.methods)];
  switch (shape.type) {
    case 'uml-class':
      return {
        ...(props.stereotype ? { stereotype: props.stereotype } : {}),
        stereotypeDivider: false,
        name: name('ClassName'),
        italicName: false,
        sections: members,
      };
    case 'uml-interface':
      return { stereotype: 'interface', stereotypeDivider: true, name: name('IInterface'), italicName: false, sections: members };
    case 'uml-abstract-class':
      return { stereotype: 'abstract', stereotypeDivider: true, name: name('AbstractClass'), italicName: true, sections: members };
    case 'uml-enum':
      return {
        stereotype: 'enumeration',
        stereotypeDivider: true,
        name: name('EnumType'),
        italicName: false,
        sections: [(props.values ?? []).map((v) => ({ text: v, underline: false }))],
      };
    default:
      return null;
  }
}

const headerHeight = (c: ClassBoxContent) => (c.stereotype ? STEREOTYPE_BAND + NAME_BAND_UNDER_STEREOTYPE : NAME_BAND);
const sectionHeight = (rows: ClassRow[]) =>
  rows.length === 0 ? EMPTY_SECTION : rows.length * CLASS_MEMBER_FONT * LINE_FACTOR + 2 * PAD;

/** The height a class box needs to show all of its content at full size. */
export function classBoxNeededHeight(c: ClassBoxContent): number {
  return headerHeight(c) + c.sections.reduce((sum, rows) => sum + sectionHeight(rows), 0);
}

/** Lay `content` out in a box `height` tall. */
export function layoutClassBox(content: ClassBoxContent, height: number): ClassBoxLayout {
  const needed = classBoxNeededHeight(content);
  const scale = height >= needed ? 1 : Math.max(0.01, height / needed);
  const header = headerHeight(content) * scale;
  // Spare height is shared evenly, so a box taller than its content keeps the
  // compartments' proportions (an empty class reads as before).
  const spare = scale === 1 && content.sections.length > 0 ? (height - needed) / content.sections.length : 0;
  const sections: ClassBoxLayout['sections'] = [];
  let top = header;
  for (const rows of content.sections) {
    const h = sectionHeight(rows) * scale + spare;
    sections.push({ top, height: h });
    top += h;
  }
  const memberFont = CLASS_MEMBER_FONT * scale;
  return {
    scale,
    nameFont: CLASS_NAME_FONT * scale,
    memberFont,
    lineHeight: memberFont * LINE_FACTOR,
    stereotypeY: content.stereotype ? (STEREOTYPE_BAND / 2) * scale : null,
    nameY: content.stereotype ? (STEREOTYPE_BAND + NAME_BAND_UNDER_STEREOTYPE / 2) * scale : header / 2,
    stereotypeDividerY: content.stereotype && content.stereotypeDivider ? STEREOTYPE_BAND * scale : null,
    sections,
  };
}

/** Where row `index` of compartment `section` sits (the middle of its text), from the box's top. */
export function classRowY(layout: ClassBoxLayout, section: number, index: number): number {
  return layout.sections[section]!.top + PAD * layout.scale + (index + 0.5) * layout.lineHeight;
}

/**
 * The CSS fonts a class box draws in at `layout`'s scale. A stereotype is never
 * smaller than the members listed under it (Shape Library Quality Review,
 * finding F).
 */
export function classBoxFonts(content: ClassBoxContent, layout: Pick<ClassBoxLayout, 'nameFont' | 'memberFont'>) {
  const family = canvasFont();
  return {
    stereotype: `italic ${Math.max(layout.nameFont * 0.75, layout.memberFont)}px ${family}`,
    name: `${content.italicName ? 'italic ' : ''}bold ${layout.nameFont}px ${family}`,
    member: `${layout.memberFont}px ${family}`,
  };
}

/** The room the name and the stereotype get across: they're centred, and squeezed past it. */
export const classTitleWidth = (width: number) => Math.max(1, width - 2 * TITLE_MARGIN);
/** The room a member row gets across; a longer row is squeezed rather than drawn past the edge. */
export const classRowWidth = (width: number) => Math.max(1, width - 2 * CLASS_ROW_INSET);

/**
 * The size a class box needs for its content at full size: tall enough for
 * every row, and wide enough for its longest row, its name and its stereotype.
 */
export function fitClassBox(content: ClassBoxContent, measure: FontMeasurer): { width: number; height: number } {
  const fonts = classBoxFonts(content, { nameFont: CLASS_NAME_FONT, memberFont: CLASS_MEMBER_FONT });
  const rows = content.sections.flat().map((r) => measure(r.text, fonts.member));
  const title = [measure(content.name, fonts.name)];
  if (content.stereotype) title.push(measure(`«${content.stereotype}»`, fonts.stereotype));
  const width = Math.max(Math.max(0, ...rows) + 2 * CLASS_ROW_INSET, Math.max(...title) + 2 * TITLE_MARGIN);
  return { width: Math.ceil(width), height: Math.ceil(classBoxNeededHeight(content)) };
}
