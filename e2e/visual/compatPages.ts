// The parts of the `pnpm compat` report that need no browser: the page difference, which
// annotations redcolumn imported, and the HTML.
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

/** Which annotations became markups: their own, an item of a count, or a reply or state of one. */
export function matchImports(annots: Annot[], markups: { pageIndex: number; type: string; pdfAnnot?: { index: number; members?: number[]; owned?: number[] } }[]): ListedAnnot[] {
  const found = new Map<string, string>();
  for (const m of markups) {
    const link = m.pdfAnnot;
    if (!link) continue;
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

const apart = (a: Image, i: number, b: Image, j: number) => Math.max(Math.abs(a.data[i]! - b.data[j]!), Math.abs(a.data[i + 1]! - b.data[j + 1]!), Math.abs(a.data[i + 2]! - b.data[j + 2]!));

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
  const ink = compare(chrome, redcolumn, { radius: 3, share: 1, cluster: Infinity, ink: Infinity });
  const data = new Uint8Array(ink.diff.data);
  let differing = 0;
  let colour = 0;
  for (let y = 0; y < chrome.height; y++)
    for (let x = 0; x < chrome.width; x++) {
      const i = (y * chrome.width + x) * 4;
      if (apart(chrome, i, redcolumn, i) <= TOLERANCE) continue;
      differing++;
      const marked = (data[i] === 220 && data[i + 1] === 0) || (data[i] === 0 && data[i + 1] === 90);
      if (!marked && (unmatched(chrome, redcolumn, x, y) || unmatched(redcolumn, chrome, x, y))) {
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

/** Where the calibration page's squares are drawn: their centres, in points from the top left. */
export const calibrationPoints = (width: number, height: number): [number, number][] => [[50, 50], [width - 50, 50], [50, height - 50]];

/**
 * Where a page really is in a screenshot, from the centres of the calibration squares near where
 * `guess` puts them. A viewer's white box is only good to a pixel; the ink's centre is good to a
 * fraction of one.
 */
export function measurePlacement(image: Image, width: number, height: number, guess: { origin: [number, number]; scale: [number, number] }): { origin: [number, number]; scale: [number, number] } {
  const points = calibrationPoints(width, height);
  const centres = points.map(([x, y]) => {
    const [cx, cy] = [Math.round(guess.origin[0] + x * guess.scale[0]), Math.round(guess.origin[1] + y * guess.scale[1])];
    let [total, sx, sy] = [0, 0, 0];
    for (let py = Math.max(0, cy - 30); py < Math.min(image.height, cy + 30); py++)
      for (let px = Math.max(0, cx - 30); px < Math.min(image.width, cx + 30); px++) {
        const ink = 255 - image.data[(py * image.width + px) * 4]!;
        total += ink;
        sx += ink * (px + 0.5);
        sy += ink * (py + 0.5);
      }
    if (!total) throw new Error('A calibration square is not where the page should be');
    return [sx / total, sy / total] as const;
  });
  const scale: [number, number] = [(centres[1]![0] - centres[0]![0]) / (points[1]![0] - points[0]![0]), (centres[2]![1] - centres[0]![1]) / (points[2]![1] - points[0]![1])];
  return { origin: [centres[0]![0] - points[0]![0] * scale[0], centres[0]![1] - points[0]![1] * scale[1]], scale };
}

/** White over the outermost `n` pixels, where resampling mixes in the viewer's background. */
export function blankEdge(image: Image, n = 2): Image {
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
  for (const m of markups) {
    const t = types.get(m.type) ?? { type: m.type, total: 0, imported: 0 };
    types.set(m.type, t);
    t.total++;
    if (m.imported) t.imported++;
  }
  return [...types.values()].sort((a, b) => a.type.localeCompare(b.type));
}

function pageSection(p: PageResult, markups: ListedAnnot[]): string {
  const here = markups.filter((m) => m.pageIndex === p.page - 1);
  const picture = (src: string, caption: string) => `<figure><img src="${src}" alt="${caption}, page ${p.page}"><figcaption>${caption}</figcaption></figure>`;
  const rows = here.map((m) => `<tr class="${m.imported ? '' : 'no'}"><td>${escape(m.type)}</td><td>${escape(m.subject)}</td><td>${m.imported ? `yes, as ${escape(m.imported)}` : 'NO'}</td></tr>`);
  return `<section id="p${p.page}">
<h2>Page ${p.page}${p.rotate ? ` <small>turned ${p.rotate}°</small>` : ''}</h2>
<p class="numbers">${pct(p.stats.differing)} of pixels differ · missing from redcolumn ${pct(p.stats.missing)} of Chrome's ink · extra ${pct(p.stats.extra)} of redcolumn's ink · another colour ${pct(p.stats.colour)} of the page · ${here.filter((m) => m.imported).length}/${here.length} annotations imported</p>
<div class="pictures">${picture(p.chrome, 'Chrome')}${picture(p.redcolumn, 'redcolumn')}${picture(p.difference, 'difference')}</div>
<details><summary>Annotations on this page</summary><table><tr><th>Type</th><th>Subject</th><th>Imported</th></tr>${rows.join('')}</table></details>
</section>`;
}

/** The whole report as one self-contained file. */
export function reportHtml(r: Report): string {
  const visual = r.pages.length
    ? `<p>Chrome ${escape(r.chromeVersion ?? '')} (the installed Google Chrome, its built-in PDF viewer, new headless mode) draws the appearance saved in the file, as Bluebeam does. redcolumn is the web app in Playwright's Chromium, with its default Preferences (metric, in metres), so a measurement the file gives in another unit reads differently. Both are placed and resampled at the same pixels per point; Chrome's placement is measured with a calibration page. In the difference: <b style="color:#dc00c8">magenta</b> only Chrome drew, <b style="color:#005aff">blue</b> only redcolumn drew, <b style="color:#ff8c00">orange</b> drawn in another colour. Thin fringes are antialiasing and font differences. Click a picture to enlarge it.</p>
<h2>Pages</h2>
<table><tr><th>Page</th><th>Pixels differ</th><th>Missing</th><th>Extra</th><th>Colour</th></tr>${r.pages.map((p) => `<tr><td><a href="#p${p.page}">${p.page}</a></td><td>${pct(p.stats.differing)}</td><td>${pct(p.stats.missing)}</td><td>${pct(p.stats.extra)}</td><td>${pct(p.stats.colour)}</td></tr>`).join('')}</table>
<h2>Markups by type</h2>
<p>An annotation that is not imported is still drawn from its saved appearance, so it can look right while being impossible to select or edit.</p>
<table><tr><th>Type</th><th>In the file</th><th>Imported</th><th>Not imported</th></tr>${byType(r.markups).map((t) => `<tr class="${t.imported < t.total ? 'no' : ''}"><td>${escape(t.type)}</td><td>${t.total}</td><td>${t.imported}</td><td>${t.total - t.imported}</td></tr>`).join('')}</table>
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
img.big{position:fixed;inset:0;margin:auto;width:auto;max-width:100vw;max-height:100vh;z-index:9;box-shadow:0 0 0 100vmax #000a;cursor:zoom-out}
figcaption,.numbers{color:#555;font-size:12px}.absent{background:#fff3d6;padding:8px 16px}pre{white-space:pre-wrap;font-size:11px}
</style>
<h1>Compatibility check</h1>
${visual}
<h2>Compatibility matrix</h2>
${r.matrix ?? '<p class="absent">The fixture run did not finish, so there is no matrix.</p>'}
<script>for (const i of document.querySelectorAll('img')) i.onclick = () => i.classList.toggle('big');</script>
`;
}
