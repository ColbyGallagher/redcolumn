// Every page of a PDF as Chrome's viewer shows it, as redcolumn shows it, and the difference. Run by
// `pnpm compat` (scripts/compat.mjs), which gives it the PDF and the folder to write in. Nothing is
// asserted about how alike they are: the report is for a person to read.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, test } from '@playwright/test';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, rgb } from 'pdf-lib';
import { crop, type Image } from './compare.ts';
import { blankEdge, calibrationPoints, fewerColours, matchImports, measurePlacement, pageDiff, reportHtml, type Annot, type PageResult } from './compatPages.ts';
import { readItems, type PageInfo } from './items.ts';
import { chromeShots, redcolumnShots, type PageShot } from './render.ts';
import { dataUri } from './report.ts';
import { makeTempDir, removeTempDir } from '../../scripts/lib/safe-node.mjs';

/** Pixels per point the two viewers are compared at, and shown at in the report (a smaller file). */
const PX = 2;
const SHOWN = 1.5;

/** Every annotation on every page. Pop-up windows are left out: they belong to their markup. */
async function annotations(bytes: Uint8Array): Promise<Annot[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: Annot[] = [];
  for (const [pageIndex, page] of doc.getPages().entries())
    for (const [index, ref] of (page.node.Annots()?.asArray() ?? []).entries()) {
      const a = doc.context.lookup(ref);
      if (!(a instanceof PDFDict)) continue;
      const name = (key: string) => a.lookupMaybe(PDFName.of(key), PDFName)?.decodeText() ?? '';
      const subtype = name('Subtype');
      if (subtype === 'Popup') continue;
      const subject = a.lookupMaybe(PDFName.of('Subj'), PDFString, PDFHexString)?.decodeText() ?? '';
      out.push({ pageIndex, index, type: name('IT') ? `${subtype} / ${name('IT')}` : subtype, subject });
    }
  return out;
}

/**
 * Chrome's shots with each page's place measured: the same viewer and window are shown a blank page of
 * that size with squares at known points. The viewer's white box alone is out by up to a pixel.
 */
async function calibrate(shots: PageShot[], pages: PageInfo[], work: string): Promise<PageShot[]> {
  const places = new Map<string, Pick<PageShot, 'origin' | 'scale'>>();
  const out: PageShot[] = [];
  for (const [i, { width, height }] of pages.entries()) {
    const size = `${width} x ${height}`;
    let place = places.get(size);
    if (!place) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([width, height]);
      for (const [x, y] of calibrationPoints(width, height)) page.drawRectangle({ x: x - 10, y: height - y - 10, width: 20, height: 20, color: rgb(0, 0, 0) });
      const [shot] = await chromeShots(await doc.save(), [{ rotate: 0, width, height }], PX, work);
      place = measurePlacement(shot!.image, width, height, shot!);
      places.set(size, place);
    }
    out.push({ ...shots[i]!, ...place });
  }
  return out;
}

test('compatibility report', async ({ baseURL }) => {
  const source = process.env.REDCOLUMN_COMPAT_PDF!;
  const out = process.env.REDCOLUMN_COMPAT_OUT!;
  const work = makeTempDir('rc-compat-');
  try {
    const bytes = new Uint8Array(readFileSync(source));
    const file = join(work, 'compat.pdf');
    writeFileSync(file, bytes);
    const { pages } = await readItems(bytes);

    const chrome = await chromium.launch({ channel: 'chrome' });
    const chromeVersion = chrome.version();
    await chrome.close();
    const reference = await calibrate(await chromeShots(bytes, pages, PX, work), pages, work);
    const ours = await redcolumnShots(baseURL!, file, pages, PX);
    const listed = matchImports(await annotations(bytes), ours.markups);

    const results: PageResult[] = pages.map((page, i) => {
      const box: [number, number, number, number] = [0, 0, page.width, page.height];
      const full = [reference[i]!, ours.shots[i]!].map((s) => blankEdge(crop(s.image, s.origin, s.scale, box, PX)));
      const diff = pageDiff(full[0]!, full[1]!);
      const shown = (image: Image) => dataUri(fewerColours(crop(image, [0, 0], [PX, PX], box, SHOWN)));
      return { page: i + 1, rotate: page.rotate, chrome: shown(full[0]!), redcolumn: shown(full[1]!), difference: shown(diff.image), stats: diff.stats };
    });

    const matrix = join(out, 'matrix.html');
    writeFileSync(join(out, 'report.html'), reportHtml({ pages: results, markups: listed, chromeVersion, matrix: existsSync(matrix) ? readFileSync(matrix, 'utf8') : null }));
    for (const r of results) console.log(`page ${r.page}: ${(r.stats.differing * 100).toFixed(2)}% of pixels differ; missing ${(r.stats.missing * 100).toFixed(1)}%, extra ${(r.stats.extra * 100).toFixed(1)}%, colour ${(r.stats.colour * 100).toFixed(2)}%`);
    console.log(`not imported: ${listed.filter((a) => !a.imported).length} of ${listed.length} annotations`);
  } finally {
    removeTempDir(work);
  }
});
