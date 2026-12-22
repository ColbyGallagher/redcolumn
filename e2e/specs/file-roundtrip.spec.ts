import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';
import { unzip } from '../support/files.ts';

// File menu saves, exports and imports, round-tripped on fixtures/plan.pdf (three 1224 x 792 pt
// sheets). Each test draws a rectangle over the plan's room (x 300, y 200, 200 x 100 pt from the
// page's top-left), writes it out, and reads the file back: a PDF annotation's /Rect is in PDF
// points from the bottom-left, so the room is [300, 792 - 300, 500, 792 - 200] = [300, 492, 500, 592].
const { room } = PLAN;
const H = PLAN.page.height;
const ROOM_PDF = [room.x, H - room.y - room.h, room.x + room.w, H - room.y];

/** Draws a rectangle over the room on page 1 and returns it as list_markups reports it. */
async function drawRoom(app: App) {
  await app.tool('rect');
  await app.drag([room.x, room.y], [room.x + room.w, room.y + room.h]);
  await app.tool('select');
  await expect.poll(async () => (await app.markups()).length).toBe(1);
  return (await app.markups())[0]!;
}

/** A markup's bounding box in page points, rounded. */
const box = (points: [number, number][]) => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round);
};
const ROOM_BOX = [room.x, room.y, room.x + room.w, room.y + room.h];

/** Runs a command and returns the one file it saved. */
async function savedBy(app: App, command: string) {
  const before = (await app.saved()).length;
  await app.cmd(command);
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  return (await app.saved()).at(-1)!;
}

/** Runs an import command and answers its file picker with `bytes`. */
async function importFile(app: App, command: string, name: string, bytes: Buffer) {
  const chooser = app.page.waitForEvent('filechooser');
  await app.cmd(command);
  await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
}

/** Each page's annotations in a saved PDF: subtype and /Rect (PDF points). */
async function annotations(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPages().map((p) => {
    const annots = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    return (annots?.asArray() ?? [])
      .map((ref) => doc.context.lookup(ref, PDFDict))
      .filter((d) => d.get(PDFName.of('Subtype'))?.toString() !== '/Popup')
      .map((d) => ({
        subtype: d.get(PDFName.of('Subtype'))!.toString(),
        rect: d.lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber()),
      }));
  });
}

/** A rect written around the room: the room's edges, widened by at most a line width on each side. */
function expectAroundRoom(rect: number[]) {
  expect(rect).toHaveLength(4);
  for (let i = 0; i < 4; i++) {
    const outwards = i < 2 ? ROOM_PDF[i]! - rect[i]! : rect[i]! - ROOM_PDF[i]!;
    expect(outwards, `rect[${i}] = ${rect[i]} vs room ${ROOM_PDF[i]}`).toBeGreaterThanOrEqual(-0.5);
    expect(outwards, `rect[${i}] = ${rect[i]} vs room ${ROOM_PDF[i]}`).toBeLessThanOrEqual(5);
  }
}

/** The system's share sheet, answered here: it keeps the file it was given. */
async function stubShareSheet(app: App) {
  await app.page.evaluate(() => {
    Object.assign(navigator, {
      canShare: (d: { files?: File[] }) => !!d.files?.length,
      share: async (d: { files: File[] }) => {
        const f = d.files[0]!;
        const bytes = new Uint8Array(await f.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        Object.assign(window, { __shared: { name: f.name, b64: btoa(bin) } });
      },
    });
  });
}

/** The file the stubbed share sheet was given. */
async function sharedFile(app: App) {
  await expect.poll(() => app.page.evaluate(() => !!(window as unknown as { __shared?: object }).__shared)).toBe(true);
  const { name, b64 } = await app.page.evaluate(() => (window as unknown as { __shared: { name: string; b64: string } }).__shared);
  return { name, bytes: Buffer.from(b64, 'base64') };
}

test.describe('file round trips', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('file.save writes the PDF with its markups as annotations', async ({ app }) => {
    await drawRoom(app);
    const file = await savedBy(app, 'file.save');
    expect(file.name).toBe('plan.pdf');
    const annots = await annotations(file.bytes);
    expect(annots.map((a) => a.length)).toEqual([1, 0, 0]);
    expect(annots[0]![0]!.subtype).toBe('/Square');
    expectAroundRoom(annots[0]![0]!.rect);
    await expect(app.notice()).toContainText('Saved plan.pdf.');
  });

  test('file.saveAll saves every open document with its own markups', async ({ app }) => {
    await drawRoom(app);
    await app.open('plan-rev1.pdf');
    // A second rectangle, on plan-rev1's page 1 only: half the room.
    await app.tool('rect');
    await app.drag([room.x, room.y], [room.x + room.w / 2, room.y + room.h]);
    await app.tool('select');
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const before = (await app.saved()).length;
    await app.cmd('file.saveAll');
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 2);
    const files = (await app.saved()).slice(before);
    expect(files.map((f) => f.name).sort()).toEqual(['plan (markups).pdf', 'plan-rev1 (markups).pdf']);
    const plan = await annotations(files.find((f) => f.name === 'plan (markups).pdf')!.bytes);
    const rev1 = await annotations(files.find((f) => f.name === 'plan-rev1 (markups).pdf')!.bytes);
    expect(plan.map((a) => a.length)).toEqual([1, 0, 0]);
    expect(rev1.map((a) => a.length)).toEqual([1, 0, 0]);
    expectAroundRoom(plan[0]![0]!.rect);
    // plan-rev1's is the left half: its right edge at x = 300 + 100 = 400.
    const half = rev1[0]![0]!.rect;
    expect(half[2]! - (room.x + room.w / 2)).toBeGreaterThanOrEqual(-0.5);
    expect(half[2]! - (room.x + room.w / 2)).toBeLessThanOrEqual(5);
  });

  test('file.share hands the PDF, with its markups, to the system’s share sheet', async ({ app }) => {
    await drawRoom(app);
    await stubShareSheet(app);
    await app.cmd('file.share');
    const shared = await sharedFile(app);
    expect(shared.name).toBe('plan (markups).pdf');
    const annots = await annotations(shared.bytes);
    expect(annots.map((a) => a.length)).toEqual([1, 0, 0]);
    expectAroundRoom(annots[0]![0]!.rect);
  });

  // #756: the thumbnail menu shared the whole document, whichever pages were selected.
  test('Email Pages… on a thumbnail shares only that page, with its markups and scale', async ({ app }) => {
    await app.calibrate();
    await drawRoom(app);
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await thumbs.nth(1).click();
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewer.currentPageIndex)).toBe(1);
    // A second markup, on page 2: an ellipse, so the two pages' markups can't be mistaken.
    await app.tool('ellipse');
    await app.drag([700, 450], [800, 550]);
    await app.tool('select');
    await expect.poll(async () => (await app.markups()).length).toBe(2);
    await stubShareSheet(app);
    await thumbs.nth(1).click({ button: 'right' });
    await app.page.locator('.ctx-menu .menu-item', { hasText: 'Email Pages…' }).click();

    const shared = await sharedFile(app);
    expect(shared.name).toBe('plan (page 2).pdf');
    const annots = await annotations(shared.bytes);
    expect(annots.map((a) => a.map((x) => x.subtype))).toEqual([['/Circle']]);
    const doc = await PDFDocument.load(shared.bytes);
    expect(doc.getPage(0).node.lookupMaybe(PDFName.of('VP'), PDFArray)?.size()).toBe(1);
    // No other page travels with it.
    const pages = doc.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Page'));
    expect(pages).toHaveLength(1);
    // The open document keeps its pages and markups.
    expect((await app.documents())[0]!.pageCount).toBe(3);
    expect(await app.markups()).toHaveLength(2);
  });

  /** Page 2's thumbnail › Email Pages…. */
  async function emailPage2(app: App) {
    await app.cmd('document.thumbnails');
    await app.page.locator('.thumbs .thumb').nth(1).click({ button: 'right' });
    await app.page.locator('.ctx-menu .menu-item', { hasText: 'Email Pages…' }).click();
  }

  // #756: the Windows desktop app said "Attached: …" in an email with nothing attached.
  test('Email Pages… on Windows desktop opens a draft with the page attached', async ({ app }) => {
    test.skip(app.kind !== 'desktop' || process.platform !== 'win32', 'the Windows desktop app only');
    const mail = await app.stubMail(true);
    await emailPage2(app);
    await expect(app.notice()).toContainText('Asked Windows to open a new email with plan (page 2).pdf attached.');
    const [draft, ...more] = await mail.drafts();
    expect(more).toEqual([]);
    expect(draft!.split('\r\n').slice(0, 2)).toEqual(['X-Unsent: 1', 'Subject: plan.pdf']);
    expect(draft).toContain('filename="plan (page 2).pdf"');
    const base64 = draft!.split('Content-Transfer-Encoding: base64\r\n\r\n')[1]!.split('\r\n--')[0]!;
    expect((await PDFDocument.load(Buffer.from(base64, 'base64'))).getPageCount()).toBe(1);
    expect(await app.saved()).toEqual([]);
  });

  test('Email Pages… with no program for drafts saves the file and says to attach it', async ({ app }) => {
    test.skip(app.kind === 'desktop' && process.platform !== 'win32', 'covered by the web project');
    if (app.kind === 'desktop') await app.stubMail(false);
    else await app.page.evaluate(() => Object.assign(navigator, { canShare: () => false }));
    await emailPage2(app);
    await expect.poll(async () => (await app.saved()).map((f) => f.name), { timeout: 30_000 }).toEqual(['plan (page 2).pdf']);
    // Read from the DOM: in Electron a locator waits for ever on the mailto: navigation the app cancels.
    await expect
      .poll(() => app.page.evaluate(() => [...document.querySelectorAll('.notice')].at(-1)?.textContent ?? ''))
      .toContain(app.kind === 'desktop' ? 'It could not be attached automatically, so attach it to the new email yourself.' : 'Saved plan (page 2).pdf; attach it to the new email.');
  });

  test('file.revert undoes every change since the document was opened, and Redo brings them back', async ({ app }) => {
    expect((await app.command('file.revert')).enabled).toBe(false);
    await drawRoom(app);
    await app.tool('ellipse');
    await app.drag([700, 450], [800, 550]);
    await app.tool('select');
    await expect.poll(async () => (await app.markups()).length).toBe(2);
    // Its confirm() is accepted by the test fixture.
    await app.cmd('file.revert');
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    expect((await app.command('file.revert')).enabled).toBe(false);
    await app.cmd('edit.redo');
    await app.cmd('edit.redo');
    await expect.poll(async () => (await app.markups()).length).toBe(2);
  });

  test('file.exportXfdf writes the markups, and file.importXfdf brings them back', async ({ app }) => {
    const drawn = await drawRoom(app);
    const file = await savedBy(app, 'file.exportXfdf');
    expect(file.name).toBe('plan.xfdf');
    const xml = file.bytes.toString('utf8');
    // XFDF pages are 0-based.
    const square = /<square\b[^>]*>/.exec(xml)?.[0] ?? '';
    expect(square).toContain('page="0"');
    expectAroundRoom(/rect="([^"]+)"/.exec(square)![1]!.split(',').map(Number));

    await app.clearMarkups();
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    await importFile(app, 'file.importXfdf', 'plan.xfdf', file.bytes);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const back = (await app.markups())[0]!;
    expect(back.page).toBe(1);
    expect(back.type).toBe(drawn.type);
    expect(box(back.points)).toEqual(ROOM_BOX);
  });

  test('file.exportFdf writes the markups, and file.importFdf brings them back', async ({ app }) => {
    const drawn = await drawRoom(app);
    const file = await savedBy(app, 'file.exportFdf');
    expect(file.name).toBe('plan.fdf');
    const fdf = file.bytes.toString('latin1');
    expect(fdf.startsWith('%FDF-')).toBe(true);
    expect(fdf).toMatch(/\/Subtype\s*\/Square/);
    expectAroundRoom(/\/Rect\s*\[([^\]]+)\]/.exec(fdf)![1]!.trim().split(/\s+/).map(Number));

    await app.clearMarkups();
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    await importFile(app, 'file.importFdf', 'plan.fdf', file.bytes);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const back = (await app.markups())[0]!;
    expect(back.page).toBe(1);
    expect(back.type).toBe(drawn.type);
    expect(box(back.points)).toEqual(ROOM_BOX);
  });

  test('file.exportBax writes a Bluebeam BAX, and file.importBax brings the markups back', async ({ app }) => {
    const drawn = await drawRoom(app);
    const file = await savedBy(app, 'file.exportBax');
    expect(file.name).toBe('plan.bax');
    const xml = file.bytes.toString('utf8');
    // A <Page> for each page with markups, with its 0-based index and size: here page 1 only.
    const pages = xml.split(/<Page Index="/).slice(1);
    expect(pages.map((p) => p.slice(0, p.indexOf('"')))).toEqual(['0']);
    expect(pages[0]).toContain(`<Width>${PLAN.page.width}</Width>`);
    expect(pages[0]).toContain(`<Height>${H}</Height>`);
    // Each markup's PDF dictionary is zlib-compressed and hex-encoded.
    const raws = [...pages[0]!.matchAll(/<Raw>([0-9A-Fa-f]+)<\/Raw>/g)].map((m) => inflateSync(Buffer.from(m[1]!, 'hex'), { maxOutputLength: 64 * 1024 * 1024 }).toString('latin1'));
    expect(raws.filter((r) => /\/Subtype\s*\/Square/.test(r))).toHaveLength(1);
    const dict = raws.find((r) => /\/Subtype\s*\/Square/.test(r))!;
    expectAroundRoom(/\/Rect\s*\[([^\]]+)\]/.exec(dict)![1]!.trim().split(/\s+/).map(Number));
    await expect(app.notice()).toContainText('Bluebeam BAX');

    await app.clearMarkups();
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    await importFile(app, 'file.importBax', 'plan.bax', file.bytes);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const back = (await app.markups())[0]!;
    expect(back.page).toBe(1);
    expect(back.type).toBe(drawn.type);
    expect(box(back.points)).toEqual(ROOM_BOX);
  });

  test('file.importPdfMarkups brings another PDF’s markups onto the same pages', async ({ app }) => {
    const drawn = await drawRoom(app);
    const pdf = await savedBy(app, 'file.saveAs');
    await app.clearMarkups();
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    await importFile(app, 'file.importPdfMarkups', 'reviewed.pdf', pdf.bytes);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const back = (await app.markups())[0]!;
    expect(back.page).toBe(1);
    expect(back.type).toBe(drawn.type);
    expect(box(back.points)).toEqual(ROOM_BOX);
  });

  test('file.exportCsv lists each markup with its measurement', async ({ app }) => {
    await app.calibrate();
    // Measure the room: at 10 ft per 100 pt, 200 x 100 pt is 20 ft x 10 ft = 200 sq ft.
    await app.tool('area');
    await app.clicks([[room.x, room.y], [room.x + room.w, room.y], [room.x + room.w, room.y + room.h], [room.x, room.y + room.h]], 'enter');
    await app.tool('select');
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const file = await savedBy(app, 'file.exportCsv');
    expect(file.name).toBe('plan markups.csv');
    // A byte-order mark so Excel reads it as UTF-8, then a header row and one row per markup.
    expect([...file.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const rows = file.bytes.toString('utf8').slice(1).trim().split(/\r?\n/);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('Area');
    expect(rows[1]).toMatch(/\b200(\.0+)? sf\b|\b200(\.0+)? sq ?ft\b|\b200(\.0+)? ft²/);
  });

  test('file.exportSummary writes a summary of the document’s markups', async ({ app }) => {
    await drawRoom(app);
    await app.cmd('file.exportSummary');
    const summary = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Markup Summary' }) });
    await expect(summary).toBeVisible();
    await summary.getByRole('tab', { name: 'Output' }).click();
    await summary.getByLabel('Export as').selectOption({ label: 'CSV' });
    await summary.getByLabel('File name').fill('Room summary');
    const before = (await app.saved()).length;
    await summary.getByRole('button', { name: 'OK' }).click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
    const file = (await app.saved()).at(-1)!;
    expect(file.name).toBe('Room summary.csv');
    const rows = file.bytes.toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(rows.filter((r) => r.includes('Rectangle'))).toHaveLength(1);
  });

  test('file.exportImages saves the current page, and all pages as a zip, at the chosen resolution', async ({ app }) => {
    await drawRoom(app);
    const dialog = () => app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Export Page Images' }) });
    // At 72 dpi a point is a pixel: the 1224 x 792 pt page is 1224 x 792 px.
    const run = async (pages: 'Current' | 'All') => {
      await app.cmd('file.exportImages');
      await expect(dialog()).toBeVisible();
      // Its selects: Format, Colour, Resolution.
      await dialog().locator('select').nth(0).selectOption('png');
      await dialog().locator('select').nth(2).selectOption('72');
      await dialog().getByLabel(pages === 'Current' ? 'Current' : `All (${PLAN.pageCount})`).check();
      const before = (await app.saved()).length;
      await dialog().getByRole('button', { name: 'Export' }).click();
      await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
      await expect(dialog()).toBeHidden();
      return (await app.saved()).at(-1)!;
    };
    const pngSize = (b: Uint8Array) => {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      expect([...b.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
      return [v.getUint32(16), v.getUint32(20)];
    };
    const one = await run('Current');
    expect(one.name).toMatch(/^plan .+\.png$/);
    expect(pngSize(one.bytes)).toEqual([PLAN.page.width, H]);
    const all = await run('All');
    expect(all.name).toBe('plan images.zip');
    const entries = unzip(all.bytes);
    expect(entries).toHaveLength(PLAN.pageCount);
    for (const e of entries) {
      expect(e.name).toMatch(/^plan .+\.png$/);
      expect(pngSize(e.data)).toEqual([PLAN.page.width, H]);
    }
  });

  test('file.publish saves a flattened copy and leaves the document as it was', async ({ app }) => {
    await drawRoom(app);
    await app.cmd('file.publish');
    const dialog = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Publish' }) });
    await expect(dialog).toBeVisible();
    const before = (await app.saved()).length;
    await dialog.getByRole('button', { name: 'Publish' }).click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
    const file = (await app.saved()).at(-1)!;
    expect(file.name).toBe('plan (published).pdf');
    // Flattened (the default): the rectangle is drawn into the page, no annotation is left.
    const doc = await PDFDocument.load(file.bytes, { ignoreEncryption: true, updateMetadata: false });
    expect(doc.getPageCount()).toBe(PLAN.pageCount);
    expect((await annotations(file.bytes)).map((a) => a.length)).toEqual([0, 0, 0]);
    // The document here keeps its markup.
    expect(await app.markups()).toHaveLength(1);
  });
});
