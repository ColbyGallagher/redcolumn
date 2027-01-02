import type { StampArtText, StampDef } from '@nb/markup';

/** The headline's size beside the other lines, and each one's row height, as a text stamp lays them out. */
const HEAD = 1.7;
const HEAD_ROW = HEAD * 1.15;
const ROW = 1.2;

/**
 * A stamp given a picture. A text stamp's wording becomes texts over the picture (its colour, the
 * first line as headline), stacked in the middle, and each field the wording does not name gets a
 * text of its own, since a picture stamp shows a field only where a text names it. The frame goes.
 * A stamp that already has a picture keeps its texts and only changes picture.
 */
export function withPicture(draft: StampDef, picture: { image: string; aspect: number }): StampDef {
  if (draft.art) return { ...draft, art: { ...draft.art, image: picture.image, aspect: picture.aspect } };
  const wording = draft.lines.filter((l) => l.trim());
  const all = wording.join('\n').toLowerCase();
  for (const f of draft.fields ?? []) {
    const label = f.label.trim();
    if (!label || all.includes(`{${label.toLowerCase()}}`)) continue;
    wording.push(f.kind === 'text' ? `${label}: {${label}}` : `{${label}}`);
  }
  const units = wording.reduce((n, _, i) => n + (i ? ROW : HEAD_ROW), 0);
  const size = Math.min(0.2, 0.9 / Math.max(units, 1));
  let y = (1 - units * size) / 2;
  const texts: StampArtText[] = wording.map((text, i) => {
    const h = (i ? ROW : HEAD_ROW) * size;
    const t: StampArtText = { text, x: 0.05, y, w: 0.9, h, size: (i ? 1 : HEAD) * size, color: draft.color, bold: !i, italic: false, align: 'center' };
    y += h;
    return t;
  });
  return { ...draft, frame: 'none', lines: texts.length ? texts.map((t) => t.text) : [draft.name], art: { image: picture.image, aspect: picture.aspect, texts } };
}
