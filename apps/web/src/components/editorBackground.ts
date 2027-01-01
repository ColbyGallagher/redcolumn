import type { MarkupStyle, TextSpan } from '@nb/markup';

// The colour behind the in-place text editor (TextEditor.tsx). The editor covers the drawn box, so it
// has to contrast with what is typed by itself.

const WHITE = '#ffffff';
/** Tried when neither white nor the markup's own colours will do: grey suits light and dark words together. */
const OTHERS = ['#1f2937', '#808080'];
/** The lowest WCAG contrast ratio taken as readable: yellow on white (1.5) is not, orange on white (2.8) is. */
const READABLE = 2;

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(color: string): number {
  const n = parseInt(color.replace('#', '').padEnd(6, '0').slice(0, 6), 16);
  const [r, g, b] = [16, 8, 0].map((shift) => {
    const v = ((n >> shift) & 255) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * The editor's background for a markup's style and styled words; undefined leaves it white.
 * Light text sits on the markup's fill (else its line colour) where it can be read there, dark
 * text on white. With no readable choice, the best one for the hardest colour wins.
 */
export function editorBackground(style: MarkupStyle, spans: readonly TextSpan[] = []): string | undefined {
  const text = style.textColor ?? style.stroke;
  const colors = [text, ...spans.flatMap((s) => s.style.color ?? [])];
  const worst = (bg: string) => Math.min(...colors.map((c) => contrast(c, bg)));
  const light = contrast(text, WHITE) < READABLE;
  const own = light ? [style.fill, style.stroke, WHITE] : [WHITE, style.fill];
  const choices = [...own, ...OTHERS].filter((c): c is string => !!c);
  const best = choices.find((c) => worst(c) >= READABLE) ?? choices.reduce((a, b) => (worst(b) > worst(a) ? b : a));
  return best === WHITE ? undefined : best;
}
