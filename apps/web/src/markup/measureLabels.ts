import { isMeasureKind, type Markup } from '@nb/markup';

/**
 * A markup as the screen shows it with View > Show Measurement Labels off: a measurement without its
 * labels. A manual quantity is kept, as its tag is the whole markup. Only for drawing and picking:
 * never store the result, which would hide the label in the saved file.
 */
export function screenMarkup(m: Markup, showLabels: boolean): Markup {
  return !showLabels && isMeasureKind(m.type) && m.type !== 'manual' ? { ...m, style: { ...m.style, showLabel: false } } : m;
}
