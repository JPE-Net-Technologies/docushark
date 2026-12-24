/**
 * Style constants for PDF export: sizes, spacing and colours. Renderers read
 * them from here rather than hardcoding values.
 */



/**
 * Centralized style config for PDF rendering.
 * All hardcoded constants live here; renderers read from this object.
 */
export const PDF_STYLE = {
  /** Font sizes for heading levels (in points) */
  headingSizes: { 1: 24, 2: 20, 3: 18, 4: 16, 5: 14, 6: 12 } as Record<number, number>,
  /** Top spacing before headings (mm), per level */
  headingTopSpacing: { 1: 8, 2: 6, 3: 5, 4: 4, 5: 3, 6: 2.5 } as Record<number, number>,
  /** Bottom spacing after headings (mm) */
  headingBottomSpacing: 1.5,
  /** Internal vertical padding inside blockquote panels (mm) */
  blockquoteVerticalPadding: 3,
  /** Default body text size (pt) */
  bodyFontSize: 12,
  /** Line height multiplier */
  lineHeight: 1.4,
  /** List indentation per level (mm) */
  listIndent: 8,
  /** Code block padding (mm) */
  codeBlockPadding: 3,
  /** Code block background color */
  codeBlockBg: '#f5f5f5',
  /** Footer height for page numbers (mm) */
  pageNumberFooterHeight: 10,
  /** Table cell padding (mm) */
  tableCellPadding: 2,
  /** Table header background */
  tableHeaderBg: '#f0f0f0',
  /** Table border color */
  tableBorderColor: '#cccccc',
  /** Table text size (pt) */
  tableFontSize: 11,
  /** Figure caption text size (pt) and colour */
  captionFontSize: 9,
  captionColor: '#787878',
  /**
   * How far text reaches above and below its baseline, in line heights. A
   * taller or deeper equation makes its line taller by the difference. With
   * these, no document font's line is taller in Paper Mode than in the PDF.
   */
  lineAscent: 0.735,
  lineDescent: 0.24,
  /** Space above and below an equation on its own line (mm) */
  mathBlockSpaceBefore: 2,
  mathBlockSpaceAfter: 4,
  /** Kept clear between a tall equation and a table cell's border or a callout's label (mm) */
  mathClearance: 1,
} as const;
