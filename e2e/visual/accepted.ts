// Differences from Chrome that are meant to be there. Each loosens the limits for one named markup,
// says why, and nothing else gets the benefit. Add to this list rather than raising the limits in
// bluebeam.visual.ts, and remove an entry once redcolumn matches.
import type { Limits } from './compare.ts';

export interface Accepted {
  /** Matches the markup's name in the report. */
  markup: RegExp;
  reason: string;
  limits: Partial<Limits>;
  /** Applies only to BLUEBEAM_VISUAL_PDF: the generated fixture avoids the difference. */
  realFileOnly?: boolean;
}

export const ACCEPTED: Accepted[] = [
  {
    markup: /^highlight( #|$)/i,
    reason: 'Revu rounds the ends of a highlighter stroke; redcolumn cuts them square.',
    // The two half-discs are about 135 px each. A highlight that is gone still fails on share and ink.
    limits: { cluster: 170 },
  },
  {
    markup: /^text box with border$/,
    reason: 'redcolumn sets text about 1 pt lower inside a bordered text box than the fixture does. No Revu sample of a bordered box has been compared yet.',
    limits: { cluster: 55 },
  },
  {
    markup: /^hatch /,
    realFileOnly: true,
    reason: "Revu starts hatch tiles at the page's PDF origin and redcolumn at its top left corner, so on most page sizes the lines are shifted. Only the amount of ink is compared.",
    limits: { share: 1, cluster: Infinity, ink: 0.12 },
  },
];

/** The limits for one markup: the usual ones, loosened by whatever is accepted for it. */
export function limitsFor(name: string, base: Limits, realFile: boolean): { limits: Limits; accepted: Accepted[] } {
  const accepted = ACCEPTED.filter((a) => (realFile || !a.realFileOnly) && a.markup.test(name));
  return { limits: Object.assign({}, base, ...accepted.map((a) => a.limits)) as Limits, accepted };
}
