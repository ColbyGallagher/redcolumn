import type { MarkupStyle } from './model';

/**
 * Colour text from files, other people's edits or the page goes into CSS (swatches) and canvas styles.
 * Only plain colours pass: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()` of plain numbers or
 * percentages, and the CSS named colours. Anything else (`url(...)`, `var(...)`, `;`, escapes, comments)
 * could make a request or reach other CSS, so it is refused.
 */

const NAMED = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue ' +
    'chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey ' +
    'darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray ' +
    'darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen ' +
    'fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
    'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen ' +
    'lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime ' +
    'limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue ' +
    'mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive ' +
    'olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum ' +
    'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue ' +
    'slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke ' +
    'yellow yellowgreen transparent'
  ).split(' '),
);

/** Longer than any colour this accepts (`rgba(100%, 100%, 100%, 100%)` with spaces). */
const MAX_LENGTH = 64;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** A number or percentage, with no exponent, unit or sign other than a leading minus. */
const NUM = '\\s*-?(?:\\d{1,3}(?:\\.\\d{1,6})?|\\.\\d{1,6})%?\\s*';
const RGB = new RegExp(`^rgba?\\((?:${NUM},){2}${NUM}(?:,${NUM})?\\)$`, 'i');

/** Whether `text` is a plain colour (see above). */
export function isSafeColour(text: unknown): text is string {
  if (typeof text !== 'string' || text.length > MAX_LENGTH) return false;
  return HEX.test(text) || RGB.test(text) || NAMED.has(text.toLowerCase());
}

/** `text` when it is a plain colour, else `fallback`. */
export function safeColour<T extends string | null | undefined>(text: unknown, fallback: T): string | T {
  return isSafeColour(text) ? text : fallback;
}

/** The line colour a style falls back to when its own is refused. */
const DEFAULT_STROKE = '#000000';

/**
 * A style's colours checked: a refused line colour becomes black, a refused fill none, refused text and
 * hatch colours unset (they then follow the line colour). Returns the same object when nothing changed.
 */
export function withSafeColours(style: MarkupStyle): MarkupStyle {
  const strokeOk = isSafeColour(style.stroke);
  const fillOk = style.fill === null || style.fill === undefined || isSafeColour(style.fill);
  const textOk = style.textColor === undefined || isSafeColour(style.textColor);
  const hatchOk = style.hatchColor === undefined || isSafeColour(style.hatchColor);
  if (strokeOk && fillOk && textOk && hatchOk) return style;
  const out: MarkupStyle = { ...style, stroke: strokeOk ? style.stroke : DEFAULT_STROKE, fill: fillOk ? style.fill : null };
  if (!textOk) delete out.textColor;
  if (!hatchOk) delete out.hatchColor;
  return out;
}
