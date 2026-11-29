/**
 * The formatting catalogue (DSK-255): every tool that formats the selection,
 * declared once with the places it appears. The ribbon's Home tab, the
 * selection bubble, the phone's writing bar and the command palette all render
 * from it, as Insert and the `/` menu render from `slashCommands.ts`. Adding a
 * formatting tool is one entry here.
 *
 * Each surface keeps its own look (button size, classes, separators); an entry
 * says what the tool is, what it does, and which section of each surface it
 * sits in. Within a section, entries appear in this list's order.
 *
 * See "The prose ribbon: where a new tool goes" in AGENTS.md.
 */
import type { Editor } from '@tiptap/core';
import {
  Bold, Italic, Underline, Strikethrough, Heading1, Heading2, List, ListOrdered, ListTodo, ListChecks,
  TextQuote, IndentDecrease, IndentIncrease, Highlighter, Link, RemoveFormatting, Subscript, Superscript,
  AlignLeft, AlignCenter, AlignRight, AlignJustify, type LucideIcon,
} from 'lucide-react';
import * as cmd from './editorCommands';
import { applyTextStyle, textStyleOf } from './proseTextStyle';
import { HIGHLIGHT_GROUP } from './color/presets';

/** Home's groups, in their default order. A person can reorder them (`uiPreferencesStore`). */
export const HOME_GROUP_ORDER = ['style', 'inline', 'blocks', 'link', 'colour', 'script', 'align', 'document'] as const;
export type HomeGroup = (typeof HOME_GROUP_ORDER)[number];

/**
 * When each Home group folds into More tools in a narrow panel: the lowest
 * folds first, wherever it sits. Falling along the default order, so the
 * default folds exactly as it did when position decided (the rarest last).
 */
export const HOME_FOLD_PRIORITY: Readonly<Record<HomeGroup, number>> = {
  style: 80,
  inline: 70,
  blocks: 60,
  link: 50,
  colour: 40,
  script: 30,
  align: 20,
  document: 10,
};

/** What each Home group is called where a person arranges them. */
export const HOME_GROUP_LABELS: Readonly<Record<HomeGroup, string>> = {
  style: 'Text style',
  inline: 'Bold, italic, underline, strikethrough',
  blocks: 'Lists and quotes',
  link: 'Link',
  colour: 'Colours and clear formatting',
  script: 'Subscript and superscript',
  align: 'Alignment',
  document: 'Document settings (Aa)',
};

export const BUBBLE_SECTIONS = ['marks', 'headings', 'extras'] as const;
export type BubbleSection = (typeof BUBBLE_SECTIONS)[number];

export const PHONE_SECTIONS = ['style', 'marks', 'lists', 'link'] as const;
export type PhoneSection = (typeof PHONE_SECTIONS)[number];

export type FormatSurface = 'home' | 'bubble' | 'phone' | 'palette';

/** Where an entry appears: its section on each surface, and whether the palette offers it. */
export interface FormatPlacements {
  home?: HomeGroup;
  bubble?: BubbleSection;
  phone?: PhoneSection;
  palette?: boolean;
}

/** A surface's own name and tooltip for a tool, where it differs from the entry's. */
export interface SurfaceText {
  label?: string;
  tip?: string;
}

/** What a tool can ask of the surface it was pressed on. */
export interface FormatUi {
  /** Open the surface's link dialog. */
  openLink(): void;
}

/** A tool that runs on press. */
export interface FormatButton {
  kind: 'button';
  id: string;
  /** Its name: the accessible name, and the tooltip unless `tip` says otherwise. */
  label: string;
  tip?: string;
  icon: LucideIcon;
  /** Another glyph on the phone's bar, where it has always had its own. */
  phoneIcon?: LucideIcon;
  /** The binding to show (`Mod+B`). Display only: the editor's keymap owns the keys. */
  shortcut?: string;
  /** Per-surface names, where a surface has always called it something else. */
  text?: Partial<Record<FormatSurface, SurfaceText>>;
  placements: FormatPlacements;
  run(editor: Editor, ui: FormatUi): void;
  isActive?(editor: Editor): boolean;
  /** Whether it shows at all (a list's indent controls show only in a list). */
  isShown?(editor: Editor): boolean;
  /** Whether it can be pressed now; shown disabled when not. */
  isEnabled?(editor: Editor): boolean;
}

/** A control each surface draws itself (a menu, a colour picker): placed here, rendered there. */
export interface FormatCustom {
  kind: 'custom';
  id: 'textStyle' | 'textColor' | 'highlightColor' | 'document';
  placements: Omit<FormatPlacements, 'palette' | 'bubble'>;
}

export type FormatEntry = FormatButton | FormatCustom;

/** The bubble's one-press highlight colour. */
export const BUBBLE_HIGHLIGHT = HIGHLIGHT_GROUP.rows[0]![0]!;

const mark = (name: string) => (editor: Editor) => editor.isActive(name);

export const FORMAT_CATALOGUE: readonly FormatEntry[] = [
  { kind: 'custom', id: 'textStyle', placements: { home: 'style', phone: 'style' } },
  {
    kind: 'button', id: 'bold', label: 'Bold', icon: Bold, shortcut: 'Mod+B',
    placements: { home: 'inline', bubble: 'marks', phone: 'marks', palette: true },
    run: (editor) => cmd.toggleBold(editor), isActive: mark('bold'),
  },
  {
    kind: 'button', id: 'italic', label: 'Italic', icon: Italic, shortcut: 'Mod+I',
    placements: { home: 'inline', bubble: 'marks', phone: 'marks', palette: true },
    run: (editor) => cmd.toggleItalic(editor), isActive: mark('italic'),
  },
  {
    kind: 'button', id: 'underline', label: 'Underline', icon: Underline, shortcut: 'Mod+U',
    placements: { home: 'inline', bubble: 'marks', phone: 'marks', palette: true },
    run: (editor) => cmd.toggleUnderline(editor), isActive: mark('underline'),
  },
  {
    kind: 'button', id: 'strike', label: 'Strikethrough', icon: Strikethrough,
    placements: { home: 'inline', bubble: 'marks', phone: 'marks', palette: true },
    run: (editor) => cmd.toggleStrike(editor), isActive: mark('strike'),
  },
  {
    kind: 'button', id: 'heading1', label: 'Heading 1', icon: Heading1,
    placements: { bubble: 'headings', palette: true },
    // Pressed again, a heading goes back to text.
    run: (editor) => applyTextStyle(editor, 'h1'), isActive: (editor) => textStyleOf(editor) === 'h1',
  },
  {
    kind: 'button', id: 'heading2', label: 'Heading 2', icon: Heading2,
    placements: { bubble: 'headings', palette: true },
    run: (editor) => applyTextStyle(editor, 'h2'), isActive: (editor) => textStyleOf(editor) === 'h2',
  },
  {
    kind: 'button', id: 'bulletList', label: 'Bullet list', tip: 'Bullet List', icon: List,
    placements: { home: 'blocks', phone: 'lists', palette: true },
    run: (editor) => cmd.toggleBulletList(editor), isActive: mark('bulletList'),
  },
  {
    kind: 'button', id: 'orderedList', label: 'Numbered list', tip: 'Numbered List', icon: ListOrdered,
    placements: { home: 'blocks', phone: 'lists', palette: true },
    run: (editor) => cmd.toggleOrderedList(editor), isActive: mark('orderedList'),
  },
  {
    kind: 'button', id: 'taskList', label: 'Task list', tip: 'Task List', icon: ListTodo, phoneIcon: ListChecks,
    placements: { home: 'blocks', phone: 'lists', palette: true },
    run: (editor) => cmd.toggleTaskList(editor), isActive: mark('taskList'),
  },
  {
    kind: 'button', id: 'blockquote', label: 'Block quote', tip: 'Block Quote', icon: TextQuote,
    placements: { home: 'blocks', palette: true },
    run: (editor) => cmd.toggleBlockquote(editor), isActive: mark('blockquote'),
  },
  {
    kind: 'button', id: 'outdent', label: 'Outdent', icon: IndentDecrease,
    placements: { phone: 'lists' },
    run: (editor) => cmd.outdentListItem(editor),
    isShown: (editor) => cmd.isInList(editor), isEnabled: (editor) => cmd.canOutdentListItem(editor),
  },
  {
    kind: 'button', id: 'indent', label: 'Indent', icon: IndentIncrease,
    placements: { phone: 'lists' },
    run: (editor) => cmd.indentListItem(editor),
    isShown: (editor) => cmd.isInList(editor), isEnabled: (editor) => cmd.canIndentListItem(editor),
  },
  {
    kind: 'button', id: 'highlight', label: 'Highlight', icon: Highlighter,
    placements: { bubble: 'extras' },
    // One press, one colour; the ribbon's picker chooses others.
    run: (editor) => (editor.isActive('highlight') ? cmd.unsetHighlight(editor) : cmd.setHighlight(editor, BUBBLE_HIGHLIGHT)),
    isActive: mark('highlight'),
  },
  {
    kind: 'button', id: 'link', label: 'Link', icon: Link,
    placements: { home: 'link', bubble: 'extras', phone: 'link' },
    text: { home: { label: 'Insert or edit link', tip: 'Insert / Edit Link' } },
    run: (_editor, ui) => ui.openLink(), isActive: mark('link'),
  },
  { kind: 'custom', id: 'textColor', placements: { home: 'colour' } },
  { kind: 'custom', id: 'highlightColor', placements: { home: 'colour' } },
  {
    kind: 'button', id: 'clearFormatting', label: 'Clear formatting', icon: RemoveFormatting,
    placements: { home: 'colour', bubble: 'extras', palette: true },
    text: { home: { tip: 'Clear Formatting' } },
    run: (editor) => cmd.clearFormatting(editor),
  },
  {
    kind: 'button', id: 'subscript', label: 'Subscript', icon: Subscript,
    placements: { home: 'script', palette: true },
    run: (editor) => cmd.toggleSubscript(editor), isActive: mark('subscript'),
  },
  {
    kind: 'button', id: 'superscript', label: 'Superscript', icon: Superscript,
    placements: { home: 'script', palette: true },
    run: (editor) => cmd.toggleSuperscript(editor), isActive: mark('superscript'),
  },
  {
    kind: 'button', id: 'alignLeft', label: 'Align left', tip: 'Align Left', icon: AlignLeft,
    // The canvas has its own "Align left" for shapes: the palette says which.
    text: { palette: { label: 'Align text left' } },
    placements: { home: 'align', palette: true },
    run: (editor) => cmd.setTextAlign(editor, 'left'), isActive: (editor) => editor.isActive({ textAlign: 'left' }),
  },
  {
    kind: 'button', id: 'alignCenter', label: 'Align center', tip: 'Align Center', icon: AlignCenter,
    // The canvas has its own "Align left" for shapes: the palette says which.
    text: { palette: { label: 'Align text center' } },
    placements: { home: 'align', palette: true },
    run: (editor) => cmd.setTextAlign(editor, 'center'), isActive: (editor) => editor.isActive({ textAlign: 'center' }),
  },
  {
    kind: 'button', id: 'alignRight', label: 'Align right', tip: 'Align Right', icon: AlignRight,
    // The canvas has its own "Align left" for shapes: the palette says which.
    text: { palette: { label: 'Align text right' } },
    placements: { home: 'align', palette: true },
    run: (editor) => cmd.setTextAlign(editor, 'right'), isActive: (editor) => editor.isActive({ textAlign: 'right' }),
  },
  {
    kind: 'button', id: 'justify', label: 'Justify', icon: AlignJustify,
    text: { palette: { label: 'Justify text' } },
    placements: { home: 'align', palette: true },
    run: (editor) => cmd.setTextAlign(editor, 'justify'), isActive: (editor) => editor.isActive({ textAlign: 'justify' }),
  },
  { kind: 'custom', id: 'document', placements: { home: 'document' } },
];

/** An entry's name on a surface. */
export function labelOn(entry: FormatButton, surface: FormatSurface): string {
  return entry.text?.[surface]?.label ?? entry.label;
}

/** An entry's tooltip on a surface. */
export function tipOn(entry: FormatButton, surface: FormatSurface): string {
  return entry.text?.[surface]?.tip ?? entry.text?.[surface]?.label ?? entry.tip ?? entry.label;
}

/** The entries in one Home group, in catalogue order. */
export function homeGroupEntries(group: HomeGroup): FormatEntry[] {
  return FORMAT_CATALOGUE.filter((entry) => entry.placements.home === group);
}

/** The bubble's buttons in one section, in catalogue order. */
export function bubbleEntries(section: BubbleSection): FormatButton[] {
  return FORMAT_CATALOGUE.filter((entry): entry is FormatButton => entry.kind === 'button' && entry.placements.bubble === section);
}

/** The entries in one section of the phone's bar, in catalogue order. */
export function phoneEntries(section: PhoneSection): FormatEntry[] {
  return FORMAT_CATALOGUE.filter((entry) => entry.placements.phone === section);
}

/** The buttons the command palette offers. */
export function paletteEntries(): FormatButton[] {
  return FORMAT_CATALOGUE.filter((entry): entry is FormatButton => entry.kind === 'button' && entry.placements.palette === true);
}

/**
 * A stored Home order made safe to use: the groups it names that still exist,
 * in its order, then any group it doesn't know (one added since) in its
 * default place relative to the groups before it.
 */
export function normalizeHomeOrder(stored: readonly string[] | null | undefined): HomeGroup[] {
  const known = new Set<string>(HOME_GROUP_ORDER);
  const order: HomeGroup[] = [];
  for (const id of Array.isArray(stored) ? stored : []) {
    if (known.has(id) && !order.includes(id as HomeGroup)) order.push(id as HomeGroup);
  }
  HOME_GROUP_ORDER.forEach((group, index) => {
    if (order.includes(group)) return;
    // After the nearest default predecessor that's placed; first if none is.
    let at = 0;
    for (let i = index - 1; i >= 0; i -= 1) {
      const before = order.indexOf(HOME_GROUP_ORDER[i]!);
      if (before !== -1) {
        at = before + 1;
        break;
      }
    }
    order.splice(at, 0, group);
  });
  return order;
}
