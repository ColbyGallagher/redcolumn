import { PDFDocument } from 'pdf-lib';
import { expect, IMPERIAL, test } from '../support/app.ts';

// OCR without a network: the browser app offers each language to download (Preferences › Advanced
// › Offline); the desktop app ships them all, so it offers nothing to download.

const LANGUAGES = ['eng', 'fra', 'deu', 'spa', 'ita', 'por', 'nld'];
test.use({ settings: { ...IMPERIAL, ocrLanguages: LANGUAGES } });

test.afterEach(async ({ app }) => {
  // Tesseract itself logs this about the Italian data, which names a word list it does not carry.
  expect(app.errors.filter((e) => !e.includes('failed to load ./ita.special-words'))).toEqual([]);
});

test('Preferences offers OCR language downloads in the browser only', async ({ app }) => {
  await app.cmd('file.preferences');
  const dialog = app.page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Advanced', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'OCR languages' })).toBeVisible();
  const downloads = dialog.getByRole('button', { name: 'Download', exact: true });
  const included = dialog.getByText('All OCR languages come with the desktop app');
  if (app.kind === 'desktop') {
    await expect(included).toBeVisible();
    await expect(downloads).toHaveCount(0);
  } else {
    await expect(downloads).toHaveCount(LANGUAGES.length);
    await expect(included).toHaveCount(0);
  }
});

test('the desktop app reads every OCR language from its own files', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'only the desktop app ships the OCR files with it');
  test.setTimeout(180_000);
  // A "scan": a picture of the words DOOR SCHEDULE on a page with no text layer.
  const png = await app.page.evaluate(async () => {
    const c = new OffscreenCanvas(1200, 300);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#000';
    ctx.font = 'bold 110px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('DOOR SCHEDULE', 40, 150);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  });
  const pdf = await PDFDocument.create();
  pdf.addPage([792, 612]).drawImage(await pdf.embedPng(Buffer.from(png, 'base64')), { x: 96, y: 231, width: 600, height: 150 });
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith('scan') && d.pageCount > 0), { timeout: 30_000 }).toBe(true);

  await app.cmd('document.ocr');
  const dialog = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'OCR' }) });
  await dialog.getByRole('button', { name: 'Run OCR' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => app.search('SCHEDULE'), { timeout: 150_000, intervals: [2000] }).toEqual([1]);
});
