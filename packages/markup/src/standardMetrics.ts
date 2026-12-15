import { StandardFontEmbedder, StandardFonts } from 'pdf-lib';
import { isFontKeyword, type FontFamily, type FontKeyword } from './fonts';

/**
 * Text widths in the PDF standard 14 fonts (their AFM metrics, as pdf-lib has them). A text box in
 * a keyword family is written to PDF in these fonts, and Revu sizes its boxes by them, so the
 * screen wraps by them too; the browser's stand-in font (Liberation Sans, Arial, ...) measures a
 * little differently and would break lines elsewhere.
 */

const FONTS: Record<FontKeyword, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

const embedders = new Map<StandardFonts, StandardFontEmbedder>();
const embedder = (name: StandardFonts) => {
  let e = embedders.get(name);
  if (!e) embedders.set(name, (e = StandardFontEmbedder.for(name as unknown as Parameters<typeof StandardFontEmbedder.for>[0])));
  return e;
};

/**
 * A width function for text in `family` (keywords only: an installed font is embedded as itself,
 * so the caller keeps its own measure), or null. A character the font cannot encode is measured
 * by `fallback`, as export writes such text another way.
 */
export function standardMeasure(family: FontFamily | undefined, bold: boolean, italic: boolean, size: number, fallback: (s: string) => number): ((s: string) => number) | null {
  const keyword = family ?? 'sans';
  if (!isFontKeyword(keyword)) return null;
  const font = embedder(FONTS[keyword][(bold ? 1 : 0) + (italic ? 2 : 0)]!);
  return (s) => {
    try {
      return font.widthOfTextAtSize(s, size);
    } catch {
      return fallback(s);
    }
  };
}
