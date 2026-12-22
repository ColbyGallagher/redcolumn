/**
 * Where each page lands on the paper (File › Print). Pure geometry, so the preview and the print
 * are laid out by the same code. Lengths are PDF points; page space and sheet space both start at
 * the top left, with the page as it is shown (/Rotate applied).
 */

/** Paper sizes, in points (portrait). */
export const PAPER_SIZES: Record<string, [number, number]> = {
  A0: [2384, 3370],
  A1: [1684, 2384],
  A2: [1191, 1684],
  A3: [842, 1191],
  A4: [595, 842],
  A5: [420, 595],
  Letter: [612, 792],
  Legal: [612, 1008],
  Tabloid: [792, 1224],
};

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A page, or the part of one, to put on paper. */
export interface PrintSource {
  page: number;
  rect: Rect;
}

export type Scaling = 'fit' | 'custom' | 'multiple' | 'tile';

export interface LayoutSetup {
  paper: string;
  landscape: boolean;
  /** Clockwise turn of the page on the paper; auto turns it to match the space it goes in. */
  rotation: 'auto' | 0 | 90 | 180 | 270;
  scaling: Scaling;
  /** Percent of full size, for `custom`. */
  scale: number;
  /** For `multiple`: pages per sheet, how many of them side by side, and the filling order. */
  perSheet: number;
  columns: number;
  order: 'across' | 'down';
  reverse: boolean;
}

export interface Placement extends PrintSource {
  /** The top left of the placed (turned and scaled) rectangle on the sheet. */
  x: number;
  y: number;
  scale: number;
  /** Clockwise quarter turns. */
  turns: number;
}

export interface Sheet {
  width: number;
  height: number;
  items: Placement[];
  /** A tile's place in its grid. */
  label?: string;
}

/** Kept clear around the paper's edge, which printers cannot reach. */
const MARGIN = 12;
const TILE_OVERLAP = 18;

export const PER_SHEET = [2, 4, 6, 9, 16];

/** The ways `n` pages can be arranged, as columns (rows follow). */
export function arrangements(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i + 1).filter((c) => n % c === 0 && (n <= 4 || (c > 1 && c < n)));
}

/** The arrangement that suits the paper: more across on landscape, more down on portrait. */
export function defaultColumns(n: number, landscape: boolean): number {
  const list = arrangements(n);
  return list[Math.floor((list.length - (landscape ? 0 : 1)) / 2)]!;
}

function turnsFor(rect: Rect, w: number, h: number, rotation: LayoutSetup['rotation']): number {
  if (rotation !== 'auto') return rotation / 90;
  return rect.w !== rect.h && w !== h && rect.w > rect.h !== w > h ? 1 : 0;
}

const turned = (rect: Rect, turns: number): [number, number] => (turns % 2 ? [rect.h, rect.w] : [rect.w, rect.h]);

/** One source centred in a cell, at `scale` or as large as the cell allows. */
function centred(src: PrintSource, cell: Rect, rotation: LayoutSetup['rotation'], scale?: number): Placement {
  const turns = turnsFor(src.rect, cell.w, cell.h, rotation);
  const [w, h] = turned(src.rect, turns);
  const s = scale ?? Math.min(cell.w / w, cell.h / h);
  return { ...src, turns, scale: s, x: cell.x + (cell.w - w * s) / 2, y: cell.y + (cell.h - h * s) / 2 };
}

/** A source at full size, split across as many sheets as it needs. */
function tiled(src: PrintSource, pw: number, ph: number, rotation: LayoutSetup['rotation']): Sheet[] {
  const o = Math.min(TILE_OVERLAP, pw / 4, ph / 4);
  const grid = (turns: number) => {
    const [w, h] = turned(src.rect, turns);
    const fits = w <= pw + 0.5 && h <= ph + 0.5;
    return { turns, w, h, cols: fits ? 1 : Math.max(1, Math.ceil((w - o) / (pw - o))), rows: fits ? 1 : Math.max(1, Math.ceil((h - o) / (ph - o))) };
  };
  // Auto takes whichever way round uses less paper.
  const [a, b] = rotation === 'auto' ? [grid(0), grid(1)] : [grid(rotation / 90), grid(rotation / 90)];
  const g = b.cols * b.rows < a.cols * a.rows ? b : a;
  if (g.cols * g.rows === 1) return [{ width: pw, height: ph, items: [{ ...src, turns: g.turns, scale: 1, x: (pw - g.w) / 2, y: (ph - g.h) / 2 }] }];
  const sheets: Sheet[] = [];
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      sheets.push({
        width: pw,
        height: ph,
        items: [{ ...src, turns: g.turns, scale: 1, x: -c * (pw - o), y: -r * (ph - o) }],
        label: `Page ${src.page + 1} · tile ${String.fromCharCode(65 + r)}${c + 1} of ${g.rows}×${g.cols}`,
      });
    }
  }
  return sheets;
}

export function layoutSheets(sources: readonly PrintSource[], setup: LayoutSetup): Sheet[] {
  const [short, long] = PAPER_SIZES[setup.paper] ?? PAPER_SIZES.A4!;
  const [pw, ph] = setup.landscape ? [long, short] : [short, long];
  const list = setup.reverse ? [...sources].reverse() : [...sources];
  const area = { x: MARGIN, y: MARGIN, w: pw - 2 * MARGIN, h: ph - 2 * MARGIN };
  if (setup.scaling === 'tile') return list.flatMap((s) => tiled(s, pw, ph, setup.rotation));
  if (setup.scaling === 'custom') {
    return list.map((s) => ({ width: pw, height: ph, items: [centred(s, { x: 0, y: 0, w: pw, h: ph }, setup.rotation, setup.scale / 100)] }));
  }
  const n = setup.scaling === 'multiple' ? setup.perSheet : 1;
  const cols = n === 1 ? 1 : arrangements(n).includes(setup.columns) ? setup.columns : arrangements(n)[0]!;
  const rows = n / cols;
  const cw = (area.w - (cols - 1) * MARGIN) / cols;
  const ch = (area.h - (rows - 1) * MARGIN) / rows;
  const sheets: Sheet[] = [];
  for (let i = 0; i < list.length; i += n) {
    const items = list.slice(i, i + n).map((s, k) => {
      const col = setup.order === 'across' ? k % cols : Math.floor(k / rows);
      const row = setup.order === 'across' ? Math.floor(k / cols) : k % rows;
      return centred(s, { x: area.x + col * (cw + MARGIN), y: area.y + row * (ch + MARGIN), w: cw, h: ch }, setup.rotation);
    });
    sheets.push({ width: pw, height: ph, items });
  }
  return sheets;
}

/** Everything the Print window sets apart from which pages: what a preset keeps. */
export interface PrintSetup extends LayoutSetup {
  content: 'all' | 'document' | 'markups';
  /** Fades the drawing so the markups stand out. */
  dim: boolean;
  greyscale: boolean;
  /** Desktop: the printer, empty for the system's default. */
  printer: string;
  copies: number;
  /** Desktop: two-sided printing, or '' for the printer's own setting. */
  duplex: '' | 'one-sided' | 'long-edge' | 'short-edge';
}

export const DEFAULT_SETUP: PrintSetup = {
  content: 'all',
  paper: 'A4',
  landscape: false,
  rotation: 'auto',
  scaling: 'fit',
  scale: 100,
  perSheet: 2,
  columns: 1,
  order: 'across',
  reverse: false,
  dim: false,
  greyscale: false,
  printer: '',
  copies: 1,
  duplex: '',
};
