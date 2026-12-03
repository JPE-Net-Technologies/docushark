/**
 * The text a lifeline's header, a time constraint and a continuation draw, at
 * the size they draw it, and the width that shows it whole. Their box widens
 * to fit it as it's edited instead of squeezing it (`growToFit`). Light, like
 * the other fit layouts: the Properties panel uses it, and the shapes' own
 * module is a lazy chunk. The shapes draw from these same helpers, so a fitted
 * box and its drawing agree.
 */
import { canvasFont } from '../../fonts/canvasFont';
import type { FontMeasurer } from '../label/fontMeasure';

/** What a sequence shape's text depends on. */
export interface SequenceTextSource {
  type: string;
  height: number;
  label?: string;
  customProperties?: unknown;
}

/** A line of text and the size it's drawn at. */
export interface TextLine {
  text: string;
  fontSize: number;
}

/** How much narrower than the box a line may be drawn: `fillText`'s max width is the width less this. */
export const LIFELINE_TEXT_INSET = 10;
export const TIME_CONSTRAINT_TEXT_INSET = 6;

/** Room a fitted box leaves beside its text: 12px a side, as a lifeline's import gives it. */
const LIFELINE_FIT_PADDING = 24;
/** 6px a side. */
const NOTE_FIT_PADDING = 12;

/** A lifeline's header: its height, its name line, and its stereotype line when one is shown. */
export function lifelineHeader(shape: SequenceTextSource): { headerHeight: number; name: TextLine; stereotype: TextLine | null } {
  const props = (shape.customProperties ?? {}) as {
    objectName?: string;
    objectType?: string;
    stereotype?: string;
    showStereotype?: boolean;
  };
  const objectName = props.objectName || shape.label || 'Object';
  const objectType = props.objectType || '';
  const stereotype = props.stereotype || '';
  const showStereotype = props.showStereotype ?? stereotype !== '';
  const headerHeight = Math.min(50, shape.height);
  const fontSize = Math.min(14, headerHeight * 0.35);
  return {
    headerHeight,
    name: { text: objectType ? `${objectName} : ${objectType}` : objectName, fontSize },
    stereotype: showStereotype && stereotype ? { text: `«${stereotype}»`, fontSize: fontSize * 0.85 } : null,
  };
}

/** A time constraint's expression: a duration, a range or a bound, else its label. */
export function timeConstraintText(shape: SequenceTextSource): TextLine {
  const props = (shape.customProperties ?? {}) as { duration?: string; minTime?: string; maxTime?: string; unit?: string };
  const duration = props.duration || '';
  const minTime = props.minTime || '';
  const maxTime = props.maxTime || '';
  const unit = props.unit || '';
  let text: string;
  if (duration) text = `{${duration}${unit}}`;
  else if (minTime && maxTime) text = `{${minTime}..${maxTime}${unit}}`;
  else if (minTime) text = `{${minTime}+${unit}}`;
  else if (maxTime) text = `{<${maxTime}${unit}}`;
  else text = shape.label || '{time}';
  return { text, fontSize: Math.min(11, shape.height * 0.6) };
}

/** A continuation's label. */
export function continuationText(shape: SequenceTextSource): TextLine {
  const props = (shape.customProperties ?? {}) as { continuationLabel?: string };
  return { text: props.continuationLabel || shape.label || 'continue', fontSize: Math.min(14, shape.height * 0.6) };
}

/** The CSS font a time constraint's expression is drawn in. */
export const timeConstraintFont = (fontSize: number) => `${fontSize}px monospace`;

/**
 * The width a lifeline, a time constraint or a continuation needs to draw its
 * text whole, with room beside it; null for other shapes.
 */
export function sequenceTextWidth(shape: SequenceTextSource, measure: FontMeasurer): number | null {
  switch (shape.type) {
    case 'seq-lifeline': {
      const { name, stereotype } = lifelineHeader(shape);
      const family = canvasFont();
      const widest = Math.max(
        measure(name.text, `${name.fontSize}px ${family}`),
        stereotype ? measure(stereotype.text, `${stereotype.fontSize}px ${family}`) : 0,
      );
      return Math.ceil(widest) + LIFELINE_FIT_PADDING;
    }
    case 'seq-time-constraint': {
      const { text, fontSize } = timeConstraintText(shape);
      return Math.ceil(measure(text, timeConstraintFont(fontSize))) + NOTE_FIT_PADDING;
    }
    case 'seq-continuation': {
      const { text, fontSize } = continuationText(shape);
      // Its round ends, a radius of half the height each, take the height between them.
      return Math.ceil(measure(text, `${fontSize}px ${canvasFont()}`)) + shape.height + NOTE_FIT_PADDING;
    }
    default:
      return null;
  }
}
