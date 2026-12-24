// Pictures of every page of a PDF: as Chrome's PDF viewer shows it, and as redcolumn does.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, expect, type Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { PNG } from 'pngjs';
import type { Image } from './compare.ts';
import { onePage } from './compatPages.ts';
import type { PageInfo } from './items.ts';

/** A screenshot with the page somewhere in it. */
export interface PageShot {
  image: Image;
  /** The page's top left corner in the screenshot. */
  origin: [number, number];
  /** Screenshot pixels per point, across and down. */
  scale: [number, number];
}

/**
 * Takes screenshots until two in a row are the same: both viewers paint in stages. A picture still
 * changing after 30 tries is returned as it is, unless `strict`.
 */
async function settled(page: Page, clip?: { x: number; y: number; width: number; height: number }, strict = false): Promise<Buffer> {
  let last = await page.screenshot({ clip });
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000);
    const next = await page.screenshot({ clip });
    if (next.equals(last)) return next;
    last = next;
  }
  if (strict) throw new Error('A page was still being painted after 30 seconds, so it cannot be compared');
  return last;
}

/** Where the white page sits on the viewer's dark background. */
function findPage(image: Image): { x: number; y: number; width: number; height: number } {
  const { width, height, data } = image;
  const white = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return data[i]! > 250 && data[i + 1]! > 250 && data[i + 2]! > 250;
  };
  // A row or column belongs to the page when a good part of it is white.
  const rows = Array.from({ length: height }, (_, y) => y).filter((y) => {
    let n = 0;
    for (let x = 0; x < width; x++) if (white(x, y)) n++;
    return n > width * 0.3;
  });
  const columns = Array.from({ length: width }, (_, x) => x).filter((x) => {
    let n = 0;
    for (let y = 0; y < height; y++) if (white(x, y)) n++;
    return n > height * 0.3;
  });
  if (!rows.length || !columns.length) throw new Error('Chrome showed no page. Is its built-in PDF viewer on?');
  const [x, y] = [columns[0]!, rows[0]!];
  return { x, y, width: columns[columns.length - 1]! - x + 1, height: rows[rows.length - 1]! - y + 1 };
}

const decode = (png: Buffer): Image => PNG.sync.read(png);

/**
 * Chrome's PDF viewer, which draws each annotation's own appearance stream, as Bluebeam does. It
 * needs real Chrome (not the Chromium Playwright downloads) in the new headless mode.
 */
export async function chromeShots(bytes: Uint8Array, pages: PageInfo[], px: number, workDir: string, compat?: { places: Pick<PageShot, 'origin' | 'scale'>[] }): Promise<PageShot[]> {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false,
    args: ['--headless=new'],
    ignoreDefaultArgs: ['--headless=old', '--disable-extensions', '--disable-component-extensions-with-background-pages'],
  });
  try {
    const shots: PageShot[] = [];
    const source = compat ? null : await PDFDocument.load(bytes);
    for (const [i, info] of pages.entries()) {
      // One page per file, so there is no scrolling to line up.
      const file = join(workDir, `page-${i + 1}.pdf`);
      if (source) {
        const one = await PDFDocument.create();
        one.addPage((await one.copyPages(source, [i]))[0]!);
        writeFileSync(file, await one.save());
      } else writeFileSync(file, await onePage(bytes, i));
      const page = await browser.newPage({ viewport: { width: Math.round(info.width * px) + 60, height: Math.round(info.height * px) + 60 } });
      await page.goto(`${pathToFileURL(file).href}#toolbar=0&navpanes=0&view=Fit`);
      // The viewer loads in its own process, with no event to wait for.
      await page.waitForTimeout(2500);
      const image = decode(await settled(page, undefined, !!compat));
      await page.close();
      // Each of these holds the whole document, so they must not pile up over a long one.
      if (compat) rmSync(file, { force: true });
      // A measured place needs no white page to find, so the page may be any colour.
      if (compat) {
        const { origin, scale } = compat.places[i]!;
        shots.push({ image, origin, scale });
        continue;
      }
      const found = findPage(image);
      const scale: [number, number] = [found.width / info.width, found.height / info.height];
      if (Math.abs(scale[0] / scale[1] - 1) > 0.01) throw new Error(`Could not find page ${i + 1} in Chrome's viewer (found ${found.width} x ${found.height} px)`);
      shots.push({ image, origin: [found.x, found.y], scale });
    }
    return shots;
  } finally {
    await browser.close();
  }
}

/** What a report needs of a markup redcolumn imported. */
export interface ImportedMarkup {
  pageIndex: number;
  points: [number, number][];
  type: string;
  /** The annotations it came from, by their position in the page's /Annots; for a Space, in /BSISpaces. */
  pdfAnnot?: { index: number; members?: number[]; owned?: number[]; space?: boolean; nm?: string; id?: string };
  nm?: string;
  scale?: unknown;
  markup?: unknown;
}

/** The same pages in redcolumn, and every markup it imported (page coordinates, y down) with its active scale. */
export async function redcolumnShots(url: string, file: string, pages: PageInfo[], px: number, compat = false): Promise<{ shots: PageShot[]; markups: ImportedMarkup[] }> {
  const browser = await chromium.launch();
  try {
    const side = Math.max(...pages.map((p) => Math.max(p.width, p.height)));
    const size = Math.round(side * px);
    const page = await browser.newPage({ viewport: { width: size + 800, height: size + 400 }, locale: 'en-US', timezoneId: 'UTC' });
    await page.addInitScript(() => {
      localStorage.setItem('nb.author', 'Visual Check');
      localStorage.setItem('nb.profiles', JSON.stringify({ profiles: [{ id: 'e2e', name: 'Default', state: { toolbarStyle: 'simplified' } }], activeId: 'e2e' }));
    });
    // Opening the file is retried: on a cold start the dev server bundles dependencies as the first
    // page asks for them, and may reload that page.
    await expect(async () => {
      await page.goto(url);
      await page.waitForFunction(() => !!window.__nb?.commands, null, { timeout: 60_000 });
      await page.locator('input[type=file][accept*="pdf"]').first().setInputFiles(file);
      // The compatibility report also covers files with no markups, or none redcolumn can import:
      // there it waits for the import to finish, however many it made.
      if (compat) await page.waitForFunction(() => !!window.__nb.tools.store?.annotationsImported(), null, { timeout: 45_000 + pages.length * 2_000 });
      else await expect.poll(() => page.evaluate(() => window.__nb.tools.store?.all().length ?? 0), { message: 'redcolumn imported no markups', timeout: 45_000 }).toBeGreaterThan(0);
    }).toPass({ timeout: 240_000 + pages.length * 4_000 });
    const shots: PageShot[] = [];
    for (const [i, info] of pages.entries()) {
      const fit = async () => {
        await page.evaluate((i) => window.__nb.viewer.goToPage(i), i);
        await page.waitForTimeout(300);
        await page.evaluate(([w, h]) => window.__nb.viewer.zoomToRect({ x: 0, y: 0, w: w!, h: h! }, 1.06), [info.width, info.height]);
        await page.mouse.move(2, 2);
        await page.waitForTimeout(500);
        return page.evaluate(([i, w, h]) => [window.__nb.viewer.pageToClient([0, 0], i!), window.__nb.viewer.pageToClient([w!, h!], i!)], [i, info.width, info.height]);
      };
      let [from, to] = await fit();
      // In a continuous view, zooming to a small page can land on its neighbour: show one page at a time.
      const view = page.viewportSize()!;
      if (compat && (from![0] < 0 || from![1] < 0 || to![0] > view.width || to![1] > view.height)) {
        await page.evaluate(() => window.__nb.viewer.setPageMode('single'));
        [from, to] = await fit();
      }
      const clip = { x: Math.floor(from![0]), y: Math.floor(from![1]), width: Math.ceil(to![0] - from![0]) + 1, height: Math.ceil(to![1] - from![1]) + 1 };
      const scale: [number, number] = [(to![0] - from![0]) / info.width, (to![1] - from![1]) / info.height];
      if (scale[0] < px * 0.8) throw new Error(`redcolumn shows page ${i + 1} at ${scale[0].toFixed(2)} px/pt, too small to compare`);
      shots.push({ image: decode(await settled(page, clip, compat)), origin: [from![0] - clip.x, from![1] - clip.y], scale });
    }
    const markups = await page.evaluate(() => {
      const store = window.__nb.tools.store as { all: () => unknown[]; scaleOf?: (m: unknown) => unknown };
      return store.all().map((raw) => {
        const m = raw as ImportedMarkup;
        return {
          pageIndex: m.pageIndex,
          type: m.type,
          points: m.points,
          pdfAnnot: m.pdfAnnot,
          nm: m.pdfAnnot?.nm ?? m.pdfAnnot?.id,
          scale: store.scaleOf ? store.scaleOf(m) : undefined,
          markup: m,
        };
      });
    });
    return { shots, markups };
  } finally {
    await browser.close();
  }
}
