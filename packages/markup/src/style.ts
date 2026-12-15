import type { Markup, MarkupStyle, MarkupType } from './model';
import { TYPE_INFO } from './types.ts';

/**
 * Line endings, chosen from the Start/End dropdowns. Hollow shapes are outlined in the line color;
 * `filled*` variants are solid. `tick` is a dimension-style perpendicular bar, `slash` an
 * architectural 45° tick.
 */
export type LineEnding =
  | 'none'
  | 'openArrow'
  | 'closedArrow'
  | 'filledArrow'
  | 'reverseOpenArrow'
  | 'reverseClosedArrow'
  | 'filledReverseArrow'
  | 'circle'
  | 'filledCircle'
  | 'square'
  | 'filledSquare'
  | 'diamond'
  | 'filledDiamond'
  | 'tick'
  | 'slash';

export const LINE_ENDINGS: { value: LineEnding; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'openArrow', label: 'Open arrow' },
  { value: 'closedArrow', label: 'Closed arrow' },
  { value: 'filledArrow', label: 'Filled arrow' },
  { value: 'reverseOpenArrow', label: 'Reverse open arrow' },
  { value: 'reverseClosedArrow', label: 'Reverse closed arrow' },
  { value: 'filledReverseArrow', label: 'Filled reverse arrow' },
  { value: 'circle', label: 'Circle' },
  { value: 'filledCircle', label: 'Filled circle' },
  { value: 'square', label: 'Square' },
  { value: 'filledSquare', label: 'Filled square' },
  { value: 'diamond', label: 'Diamond' },
  { value: 'filledDiamond', label: 'Filled diamond' },
  { value: 'tick', label: 'Tick (dimension)' },
  { value: 'slash', label: 'Slash (architectural)' },
];

export type LineDash = 'solid' | 'dashed' | 'longDash' | 'dotted' | 'dashDot' | 'dashDotDot';

export const LINE_DASHES: { value: LineDash; label: string }[] = [
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'longDash', label: 'Long dash' },
  { value: 'dotted', label: 'Dotted' },
  { value: 'dashDot', label: 'Dash dot' },
  { value: 'dashDotDot', label: 'Dash dot dot' },
];

/** Dash lengths in multiples of the line width (round caps turn zero-length dashes into dots). */
const DASH_UNITS: Record<LineDash, number[]> = {
  solid: [],
  dashed: [4, 3],
  longDash: [9, 4],
  dotted: [0, 2.5],
  dashDot: [6, 3, 0, 3],
  dashDotDot: [6, 3, 0, 3, 0, 3],
};

/** Dash array in points for a line style at `width`; empty for solid. */
export function dashPattern(dash: LineDash | undefined, width: number): number[] {
  const w = Math.max(width, 0.5);
  return (DASH_UNITS[dash ?? 'solid'] ?? []).map((u) => u * w);
}

export { customHatchId, HATCH_PATTERNS, hatchDraw, hatchScaleOf, paintHatchCell, resolveHatch } from './hatches.ts';
export type { CustomHatchId, HatchDraw, HatchElement, HatchPattern, HatchSpec, LegacyHatch, StoredHatch } from './hatches.ts';

// Keyword families map to the PDF standard fonts; a named family is an installed font (see fonts.ts).
export { canEmbedFont, cleanFontName, cssFontFamily, daFontName, familyFromPdfName, FONT_FAMILIES, FONT_KEYWORDS, fontKeyword, fontPermissions, isFontKeyword, isNamedFont, isTrueTypeOutline } from './fonts.ts';
export type { FontEmbedding, FontFamily, FontKeyword, FontPermissions } from './fonts.ts';
import { cssFontFamily } from './fonts.ts';

export type TextAlign = 'left' | 'center' | 'right' | 'justify';
export type VerticalAlign = 'top' | 'middle' | 'bottom';

/** Which style properties mean something for a markup type (drives the Properties panel). */
export interface StyleCapabilities {
  fill: boolean;
  hatch: boolean;
  dash: boolean;
  lineEnds: boolean;
  font: boolean;
  /** Text box layout: alignment and underline. */
  textLayout: boolean;
  /** Measurement value label options. */
  label: boolean;
  /** Blend mode against the page and the markups underneath. */
  blend: boolean;
  /** Dimension offset with extension lines (length). */
  leader: boolean;
  /** What `arcRadius` controls, if it is user-facing for this type. */
  arcRadius: 'Arc size' | 'Marker size' | null;
}

/** Blend modes of the PDF specification, with the canvas and /BM names of each. */
export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten' | 'colorDodge' | 'colorBurn' | 'hardLight' | 'softLight' | 'difference' | 'exclusion';

export const BLEND_MODES: { value: BlendMode; label: string; canvas: GlobalCompositeOperation; pdf: string }[] = [
  { value: 'normal', label: 'Normal', canvas: 'source-over', pdf: 'Normal' },
  { value: 'multiply', label: 'Multiply', canvas: 'multiply', pdf: 'Multiply' },
  { value: 'screen', label: 'Screen', canvas: 'screen', pdf: 'Screen' },
  { value: 'overlay', label: 'Overlay', canvas: 'overlay', pdf: 'Overlay' },
  { value: 'darken', label: 'Darken', canvas: 'darken', pdf: 'Darken' },
  { value: 'lighten', label: 'Lighten', canvas: 'lighten', pdf: 'Lighten' },
  { value: 'colorDodge', label: 'Color dodge', canvas: 'color-dodge', pdf: 'ColorDodge' },
  { value: 'colorBurn', label: 'Color burn', canvas: 'color-burn', pdf: 'ColorBurn' },
  { value: 'hardLight', label: 'Hard light', canvas: 'hard-light', pdf: 'HardLight' },
  { value: 'softLight', label: 'Soft light', canvas: 'soft-light', pdf: 'SoftLight' },
  { value: 'difference', label: 'Difference', canvas: 'difference', pdf: 'Difference' },
  { value: 'exclusion', label: 'Exclusion', canvas: 'exclusion', pdf: 'Exclusion' },
];

/** The blend mode for a PDF /BM name (Compatible counts as Normal); null for an unknown name. */
export function blendModeOfPdf(name: string | null | undefined): BlendMode | null {
  if (!name) return null;
  if (name === 'Compatible') return 'normal';
  return BLEND_MODES.find((b) => b.pdf === name)?.value ?? null;
}

/** How a markup blends: its own choice, else Multiply for highlighters, else Normal. */
export function effectiveBlendMode(m: Pick<Markup, 'type' | 'style'>): BlendMode {
  return m.style.blendMode ?? (TYPE_INFO[m.type].multiply ? 'multiply' : 'normal');
}

/**
 * Whether a markup blends only its fill and hatch: a shape with a fill (rectangle, cloud, text box,
 * callout...), as Revu's highlight does, keeping its border and text as they are. Lines, pen strokes
 * and highlighters, which have no fill, blend whole.
 */
export function blendsFillOnly(m: Pick<Markup, 'type' | 'style'>): boolean {
  return effectiveBlendMode(m) !== 'normal' && styleCapabilities(m.type).fill && !TYPE_INFO[m.type].multiply;
}

/** The /BM name to write for a markup, or null when it blends normally. */
export function pdfBlendName(m: Pick<Markup, 'type' | 'style'>): string | null {
  const mode = effectiveBlendMode(m);
  return mode === 'normal' ? null : BLEND_MODES.find((b) => b.value === mode)!.pdf;
}

export function styleCapabilities(type: MarkupType): StyleCapabilities {
  return TYPE_INFO[type].caps;
}

/** The markup's start and end line endings, falling back to the type's natural look. */
export function lineEnds(m: Pick<Markup, 'type' | 'style'>): [LineEnding, LineEnding] {
  const natural = TYPE_INFO[m.type].ends;
  if (!natural) return ['none', 'none'];
  return [m.style.startCap ?? natural[0], m.style.endCap ?? natural[1]];
}

/** CSS font shorthand for a style at `size` points. Measurement labels default to bold. */
export function cssFont(style: MarkupStyle, size: number, measure = false): string {
  const bold = style.bold ?? measure;
  return `${style.italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${size}px ${cssFontFamily(style.fontFamily)}`;
}

/** Color used for text and labels. */
export function textColor(style: MarkupStyle): string {
  return style.textColor ?? style.stroke;
}

/** Style fields a measurement label draws with, resolved to defaults. */
export function labelStyle(m: Markup): { show: boolean; background: string | null; size: number } {
  return {
    show: m.style.showLabel ?? true,
    background: m.style.labelBackground === undefined ? '#ffffff' : m.style.labelBackground,
    size: m.style.fontSize ?? 10,
  };
}
