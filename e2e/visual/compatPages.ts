// The parts of the `pnpm compat` report that need no browser: the page difference, which
// annotations redcolumn imported, and the HTML.
import { PDFDocument } from 'pdf-lib';
import { compare, type Image } from './compare.ts';

export interface Annot {
  pageIndex: number;
  /** Position in the page's /Annots. */
  index: number;
  /** Subtype, with the intent after a slash when there is one. */
  type: string;
  subject: string;
}

export interface ListedAnnot extends Annot {
  /** The type of the redcolumn markup it became (or belongs to); null when it was not imported. */
  imported: string | null;
}

/** Form fields and links are annotations in the file, but not markups: redcolumn is not meant to import them. */
export const isMarkup = (a: Annot) => !/^(Widget|Link)\b/.test(a.type);

/** Which annotations became markups: their own, an item of a count, or a reply or state of one. */
export function matchImports(annots: Annot[], markups: { pageIndex: number; type: string; pdfAnnot?: { index: number; members?: number[]; owned?: number[]; space?: boolean } }[]): ListedAnnot[] {
  const found = new Map<string, string>();
  for (const m of markups) {
    const link = m.pdfAnnot;
    // A Space's index is its place in /BSISpaces, not in /Annots: it stands for no annotation.
    if (!link || link.space) continue;
    for (const i of [link.index, ...(link.members ?? []), ...(link.owned ?? [])]) if (!found.has(`${m.pageIndex}:${i}`)) found.set(`${m.pageIndex}:${i}`, m.type);
  }
  return annots.map((a) => ({ ...a, imported: found.get(`${a.pageIndex}:${a.index}`) ?? null }));
}

export interface PageStats {
  /** Share of all pixels whose colour differs, with no tolerance for position. */
  differing: number;
  /** Share of Chrome's ink with no partner in redcolumn, and the other way round (compare.ts). */
  missing: number;
  extra: number;
  /** Share of all pixels, not already missing or extra, whose colour has no match within a pixel. */
  colour: number;
}

/** How far a channel (0-255) may differ before two pixels count as different colours. */
const TOLERANCE = 40;

/**
 * The same for a flat area: one with no edge next to the pixel in either picture, so there is no
 * antialiasing to forgive. Low enough to see a pale fill that only one viewer drew.
 */
const FLAT_TOLERANCE = 8;
/** compare.ts's partner distance, in pixels, and the edge of each picture that is not compared. */
const RADIUS = 3;
const EDGE = 2;

const apart = (a: Image, i: number, b: Image, j: number) => Math.max(Math.abs(a.data[i]! - b.data[j]!), Math.abs(a.data[i + 1]! - b.data[j + 1]!), Math.abs(a.data[i + 2]! - b.data[j + 2]!));

/** Whether the pixels around (x, y) all have about its colour. */
function flat(image: Image, x: number, y: number): boolean {
  const i = (y * image.width + x) * 4;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const [px, py] = [x + dx, y + dy];
      if (px >= 0 && py >= 0 && px < image.width && py < image.height && apart(image, i, image, (py * image.width + px) * 4) > FLAT_TOLERANCE) return false;
    }
  return true;
}

/** Whether no pixel of `to` within a pixel of (x, y) has about the colour `from` has there. */
function unmatched(from: Image, to: Image, x: number, y: number): boolean {
  const i = (y * from.width + x) * 4;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const [px, py] = [x + dx, y + dy];
      if (px >= 0 && py >= 0 && px < to.width && py < to.height && apart(from, i, to, (py * to.width + px) * 4) <= TOLERANCE) return false;
    }
  return true;
}

/**
 * The difference of two pictures of one page, the same size. compare.ts marks ink only one viewer
 * drew (magenta, blue); on top of that, orange marks places drawn in another colour, such as a
 * lighter fill, which compare.ts is deliberately blind to.
 */
export function pageDiff(chrome: Image, redcolumn: Image): { image: Image; stats: PageStats } {
  if (chrome.width !== redcolumn.width || chrome.height !== redcolumn.height) throw new Error('The two pictures of a page are not the same size');
  const ink = compare(chrome, redcolumn, { radius: RADIUS, share: 1, cluster: Infinity, ink: Infinity });
  const data = new Uint8Array(ink.diff.data);
  let differing = 0;
  let colour = 0;
  for (let y = 0; y < chrome.height; y++)
    for (let x = 0; x < chrome.width; x++) {
      const i = (y * chrome.width + x) * 4;
      const by = apart(chrome, i, redcolumn, i);
      if (by <= FLAT_TOLERANCE) continue;
      const area = flat(chrome, x, y) && flat(redcolumn, x, y);
      if (!area && by <= TOLERANCE) continue;
      differing++;
      const marked = (data[i] === 220 && data[i + 1] === 0) || (data[i] === 0 && data[i + 1] === 90);
      if (!marked && (area || unmatched(chrome, redcolumn, x, y) || unmatched(redcolumn, chrome, x, y))) {
        data.set([255, 140, 0, 255], i);
        colour++;
      }
    }
  const all = chrome.width * chrome.height;
  return { image: { width: chrome.width, height: chrome.height, data }, stats: { differing: differing / all, missing: ink.missing, extra: ink.extra, colour: colour / all } };
}

export interface PageResult {
  page: number;
  rotate: number;
  /** data: URIs of the three pictures. */
  chrome: string;
  redcolumn: string;
  difference: string;
  stats: PageStats;
}

export interface Report {
  /** Empty when no test PDF was given. */
  pages: PageResult[];
  markups: ListedAnnot[];
  chromeVersion: string | null;
  /** matrix.html from packages/markup/test/compat/run.ts, or null when it did not run. */
  matrix: string | null;
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pct = (v: number) => `${(v * 100).toFixed(2)}%`;

/**
 * The calibration page's squares: their side, and their centres in points from the top left. Both
 * shrink with a small page, so the squares stay well apart.
 */
export function calibration(width: number, height: number): { side: number; points: [number, number][] } {
  const side = Math.min(20, Math.min(width, height) / 10);
  const inset = side * 2.5;
  return { side, points: [[inset, inset], [width - inset, inset], [inset, height - inset]] };
}

/** How far, in pixels, a measured corner may be from where the viewer's white box put it. */
const OFF = 4;

/**
 * Where a page really is in a screenshot, from the centres of the calibration squares near where
 * `guess` puts them. A viewer's white box is only good to a pixel; the ink's centre is good to a
 * fraction of one.
 */
export function measurePlacement(image: Image, width: number, height: number, guess: { origin: [number, number]; scale: [number, number] }): { origin: [number, number]; scale: [number, number] } {
  const { side, points } = calibration(width, height);
  // Far enough to take in a whole square when the guess is out, never far enough to reach the next one.
  const reach = Math.ceil(side * Math.max(...guess.scale));
  const centres = points.map(([x, y]) => {
    const [cx, cy] = [Math.round(guess.origin[0] + x * guess.scale[0]), Math.round(guess.origin[1] + y * guess.scale[1])];
    let [total, sx, sy] = [0, 0, 0];
    for (let py = Math.max(0, cy - reach); py < Math.min(image.height, cy + reach); py++)
      for (let px = Math.max(0, cx - reach); px < Math.min(image.width, cx + reach); px++) {
        const ink = 255 - image.data[(py * image.width + px) * 4]!;
        total += ink;
        sx += ink * (px + 0.5);
        sy += ink * (py + 0.5);
      }
    if (!total) throw new Error('A calibration square is not where the page should be');
    return [sx / total, sy / total] as const;
  });
  const scale: [number, number] = [(centres[1]![0] - centres[0]![0]) / (points[1]![0] - points[0]![0]), (centres[2]![1] - centres[0]![1]) / (points[2]![1] - points[0]![1])];
  const origin: [number, number] = [centres[0]![0] - points[0]![0] * scale[0], centres[0]![1] - points[0]![1] * scale[1]];
  if (![...origin, ...scale].every(Number.isFinite) || scale[0] <= 0 || scale[1] <= 0) throw new Error(`A ${width} x ${height} pt page could not be measured in Chrome's viewer`);
  const off = [0, 1].flatMap((d) => {
    const size = d ? height : width;
    return [origin[d]! - guess.origin[d]!, origin[d]! + size * scale[d]! - (guess.origin[d]! + size * guess.scale[d]!)];
  });
  if (off.some((v) => Math.abs(v) > OFF)) throw new Error(`A ${width} x ${height} pt page was measured ${Math.max(...off.map(Math.abs)).toFixed(1)} px from where Chrome's viewer shows it`);
  return { origin, scale };
}

/**
 * Throws unless a screenshot of a real page looks like that of its calibration page around the page,
 * and is not just the viewer's background inside it (a page that never painted).
 */
export function checkShown(shot: Image, calibrated: Image, place: { origin: [number, number]; scale: [number, number] }, width: number, height: number, page: number): void {
  const [x0, y0] = place.origin;
  const [x1, y1] = [x0 + width * place.scale[0], y0 + height * place.scale[1]];
  let [outside, changed, inside, blank] = [0, 0, 0, 0];
  for (let y = 0; y < shot.height; y++)
    for (let x = 0; x < shot.width; x++) {
      const i = (y * shot.width + x) * 4;
      // The page's shadow reaches a few pixels out, and may depend on what the page shows.
      if (x < x0 - 6 || y < y0 - 6 || x > x1 + 6 || y > y1 + 6) {
        outside++;
        if (apart(shot, i, calibrated, i) > FLAT_TOLERANCE) changed++;
      } else if (x > x0 + 1 && y > y0 + 1 && x < x1 - 1 && y < y1 - 1) {
        inside++;
        if (apart(shot, i, calibrated, 0) <= 2) blank++;
      }
    }
  if (changed > outside * 0.01 || blank > inside * 0.99) throw new Error(`Chrome's viewer did not show page ${page} as it showed the calibration page, so it cannot be compared`);
}

/** A PDF holding only page `index`, with the document's own catalog: hidden layers and form settings stay. */
export async function onePage(bytes: Uint8Array, index: number): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  for (let i = doc.getPageCount() - 1; i >= 0; i--) if (i !== index) doc.removePage(i);
  return doc.save();
}

/** The Playwright test's time limit: opening, and each page shown twice and compared. */
export const timeoutFor = (pages: number) => 600_000 + pages * 90_000;

/** White over the outermost `n` pixels, where resampling mixes in the viewer's background. */
export function blankEdge(image: Image, n = EDGE): Image {
  const data = new Uint8Array(image.data);
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) if (x < n || y < n || x >= image.width - n || y >= image.height - n) data.set([255, 255, 255, 255], (y * image.width + x) * 4);
  return { ...image, data };
}

/** Rounds every colour to a multiple of 5 (at most 2 levels off, too little to see), which shrinks the PNGs. */
export function fewerColours(image: Image): Image {
  return { ...image, data: image.data.map((v, i) => (i % 4 === 3 ? v : Math.round(v / 5) * 5)) };
}

/** How many annotations of each type there are, and how many of them were imported. */
export function byType(markups: ListedAnnot[]): { type: string; total: number; imported: number }[] {
  const types = new Map<string, { type: string; total: number; imported: number }>();
  for (const m of markups.filter(isMarkup)) {
    const t = types.get(m.type) ?? { type: m.type, total: 0, imported: 0 };
    types.set(m.type, t);
    t.total++;
    if (m.imported) t.imported++;
  }
  return [...types.values()].sort((a, b) => a.type.localeCompare(b.type));
}

function pageSection(p: PageResult, markups: ListedAnnot[]): string {
  const all = markups.filter((m) => m.pageIndex === p.page - 1);
  const here = all.filter(isMarkup);
  const others = all.length - here.length;
  const picture = (src: string, caption: string) => `<figure><img src="${src}" alt="${caption}, page ${p.page}"><figcaption>${caption}</figcaption></figure>`;
  const rows = all.map((m) => `<tr class="${m.imported || !isMarkup(m) ? '' : 'no'}"><td>${escape(m.type)}</td><td>${escape(m.subject)}</td><td>${m.imported ? `yes, as ${escape(m.imported)}` : isMarkup(m) ? 'NO' : 'not a markup'}</td></tr>`);
  return `<section id="p${p.page}">
<h2>Page ${p.page}${p.rotate ? ` <small>turned ${p.rotate}°</small>` : ''}</h2>
<p class="numbers">${pct(p.stats.differing)} of pixels differ · missing from redcolumn ${pct(p.stats.missing)} of Chrome's ink · extra ${pct(p.stats.extra)} of redcolumn's ink · another colour ${pct(p.stats.colour)} of the page · ${here.filter((m) => m.imported).length}/${here.length} annotations imported${others ? ` · ${others} form fields and links, not counted` : ''}</p>
<div class="pictures">${picture(p.chrome, 'Chrome')}${picture(p.redcolumn, 'redcolumn')}${picture(p.difference, 'difference')}</div>
<details><summary>Annotations on this page</summary><table><tr><th>Type</th><th>Subject</th><th>Imported</th></tr>${rows.join('')}</table></details>
</section>`;
}

/** How many form fields and links the file has, when it has any. */
function others(annots: ListedAnnot[]): string {
  const counts = new Map<string, number>();
  for (const a of annots) if (!isMarkup(a)) counts.set(a.type, (counts.get(a.type) ?? 0) + 1);
  return counts.size ? `<p>Not markups: ${[...counts].map(([type, n]) => `${n} ${escape(type)}`).join(', ')}.</p>` : '';
}

/** The whole report as one self-contained file. */
export function reportHtml(r: Report): string {
  const visual = r.pages.length
    ? `<p>Chrome ${escape(r.chromeVersion ?? '')} (the installed Google Chrome, its built-in PDF viewer, new headless mode) draws the appearance saved in the file, as Bluebeam does. redcolumn is the web app in Playwright's Chromium, with its default Preferences (metric, in metres), so a measurement the file gives in another unit reads differently. Both are placed and resampled at the same pixels per point; Chrome's placement is measured with a calibration page. In the difference: <b style="color:#dc00c8">magenta</b> only Chrome drew, <b style="color:#005aff">blue</b> only redcolumn drew, <b style="color:#ff8c00">orange</b> another colour or shade, or ink moved by more than a pixel. Thin fringes are antialiasing and font differences. Click a picture to enlarge it.</p>
<p>What the figures do not see: the outer ${EDGE} pixels (${EDGE / 2} pt) of both pictures are blanked. Missing and Extra count only dark ink, and take ink within ${RADIUS} pixels (${RADIUS / 2} pt) as matched. A flat area counts as another shade only when a channel differs by more than ${FLAT_TOLERANCE} of 255 levels, and edges and text only above ${TOLERANCE}.</p>
<h2>Pages</h2>
<table><tr><th>Page</th><th>Pixels differ</th><th>Missing</th><th>Extra</th><th>Colour</th></tr>${r.pages.map((p) => `<tr><td><a href="#p${p.page}">${p.page}</a></td><td>${pct(p.stats.differing)}</td><td>${pct(p.stats.missing)}</td><td>${pct(p.stats.extra)}</td><td>${pct(p.stats.colour)}</td></tr>`).join('')}</table>
<h2>Markups by type</h2>
<p>An annotation that is not imported is still drawn from its saved appearance, so it can look right while being impossible to select or edit. Form fields and links are not markups and are listed apart.</p>
<table><tr><th>Type</th><th>In the file</th><th>Imported</th><th>Not imported</th></tr>${byType(r.markups).map((t) => `<tr class="${t.imported < t.total ? 'no' : ''}"><td>${escape(t.type)}</td><td>${t.total}</td><td>${t.imported}</td><td>${t.total - t.imported}</td></tr>`).join('')}</table>
${others(r.markups)}
${r.pages.map((p) => pageSection(p, r.markups)).join('\n')}`
    : '<p class="absent"><b>No test PDF was given, so the visual comparison was NOT RUN.</b> Pass one as <code>pnpm compat path/to/file.pdf</code> or set <code>REDCOLUMN_COMPAT_PDF</code>.</p>';
  return `<!doctype html><meta charset="utf-8"><title>Compatibility check</title>
<style>
body{font:14px/1.4 system-ui,sans-serif;margin:24px;background:#f4f4f4;color:#111}
section{background:#fff;padding:8px 16px;margin:16px 0}
table{border-collapse:collapse;background:#fff;margin:8px 0}td,th{border:1px solid #ccc;padding:2px 8px;text-align:left;font-size:12px}
tr.no td{background:#fde8e8}.s-supported{background:#e3f4e3}.s-partial{background:#fff3d6}.s-not-yet,.s-error{background:#fde8e8}.s-not-run{color:#777}
.pictures{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;align-items:start}
figure{margin:0}img{width:100%;border:1px solid #bbb;background:#fff;cursor:zoom-in}
img.big{position:fixed;inset:0;margin:auto;width:auto;max-width:100%;max-height:100%;z-index:9;box-shadow:0 0 0 9999px #000a;cursor:zoom-out}
figcaption,.numbers{color:#555;font-size:12px}.absent{background:#fff3d6;padding:8px 16px}pre{white-space:pre-wrap;font-size:11px}
</style>
<h1>Compatibility check</h1>
${visual}
<h2>Compatibility matrix</h2>
${r.matrix ?? '<p class="absent">The fixture run did not finish, so there is no matrix.</p>'}
<script>for (const i of document.querySelectorAll('img')) i.onclick = () => i.classList.toggle('big');</script>
`;
}
