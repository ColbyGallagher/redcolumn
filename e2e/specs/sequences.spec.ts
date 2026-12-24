import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';
import { pdfPages, unzip } from '../support/files.ts';

// Bulk › Run Script, Bulk › Download Copies and Bulk › Sequences on two library files, plan.pdf and
// plan-rev1.pdf (three 1224 x 792 pt sheets each), both open; plan-rev1.pdf is in front.
const W = PLAN.page.width;
const H = PLAN.page.height;
const SUBJECT_SCRIPT = 'where type is rect\nset subject "Checked in bulk"\n';

const bulkDialog = (app: App) => app.page.locator('.batch-dialog');
const sequences = (app: App) => app.page.locator('.sequences-dialog');
const subjects = async (app: App, document: string) => (await app.assistant<{ markups: { type: string; subject?: string }[] }>('list_markups', { document })).markups.map((m) => [m.type, m.subject ?? '']);

/** The Bulk dialog's result for each file, by name, once it is done. */
async function results(app: App) {
  const d = bulkDialog(app);
  await expect(d.locator('p').first()).toHaveText(/^Done: /, { timeout: 60_000 });
  const rows = d.locator('.batch-results li');
  const out: [string, string][] = [];
  for (let i = 0; i < (await rows.count()); i++) out.push([(await rows.nth(i).locator('.batch-file').textContent())!, (await rows.nth(i).locator('.print-hint').textContent())!]);
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

test.describe('bulk scripts, copies and sequences', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf', 'plan-rev1.pdf');
    // One rectangle, on plan-rev1.pdf only.
    await app.tool('rect');
    await app.drag([300, 450], [350, 500]);
  });

  test('batch.script runs a markup script on every file', async ({ app }) => {
    await app.cmd('batch.script');
    const d = bulkDialog(app);
    await d.getByLabel('Script text').fill(SUBJECT_SCRIPT);
    await d.getByLabel('Choose the files of a set or group').selectOption('all:');
    await d.locator('button[type=submit]').click();
    // plan.pdf has no rectangle: nothing to change there.
    expect(await results(app)).toEqual([
      ['plan-rev1.pdf', '1 markup changed'],
      ['plan.pdf', '0 markups changed'],
    ]);
    await d.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => subjects(app, 'plan-rev1.pdf')).toEqual([['rect', 'Checked in bulk']]);
  });

  test('a script that cannot be read cannot be run', async ({ app }) => {
    await app.cmd('batch.script');
    const d = bulkDialog(app);
    await d.getByLabel('Script text').fill('where colour is\n');
    await expect(d.locator('.print-error')).toHaveText(/^Line 1: /);
    await expect(d.locator('button[type=submit]')).toBeDisabled();
  });

  test('Tools › Scripts › Run on Files… opens Bulk Run Script with the script', async ({ app }) => {
    await app.cmd('tools.scripts');
    const scripts = app.page.locator('.scripts-dialog');
    await scripts.getByLabel('Script', { exact: true }).fill(SUBJECT_SCRIPT);
    await scripts.getByRole('button', { name: 'Run on Files…' }).click();
    await expect(scripts).toHaveCount(0);
    await expect(bulkDialog(app).locator('h3')).toHaveText('Bulk · Run Script');
    await expect(bulkDialog(app).getByLabel('Script text')).toHaveValue(SUBJECT_SCRIPT);
  });

  test('batch.download saves every file with its markups in one ZIP', async ({ app }) => {
    await app.cmd('batch.download');
    const d = bulkDialog(app);
    await d.getByLabel('Choose the files of a set or group').selectOption('all:');
    await d.locator('button[type=submit]').click();
    expect(await results(app)).toEqual([
      ['plan-rev1.pdf', 'Saved with its markups'],
      ['plan.pdf', 'Saved with its markups'],
    ]);
    const zip = (await app.saved()).at(-1)!;
    expect(zip.name).toBe('Copies.zip');
    const entries = unzip(zip.bytes);
    expect(entries.map((e) => e.name).sort()).toEqual(['plan-rev1.pdf', 'plan.pdf']);
    for (const e of entries) expect(await pdfPages(e.data)).toEqual([0, 1, 2].map(() => ({ width: W, height: H, rotation: 0 })));
  });

  test('batch.sequences: steps are added, ordered, saved, run on both files and exported', async ({ app }) => {
    await app.cmd('batch.sequences');
    const s = sequences(app);
    await expect(s).toBeVisible();
    await s.getByRole('button', { name: 'New', exact: true }).click();
    await s.getByLabel('Sequence name').fill('E2E issue set');
    const add = async (label: string, setup?: () => Promise<void>) => {
      await s.getByLabel('Add a step').selectOption({ label });
      const d = bulkDialog(app);
      await expect(d.locator('h3')).toHaveText(`Sequence step · ${label}`);
      // A step has no files of its own: they are chosen for the whole sequence.
      await expect(d.getByLabel('Choose the files of a set or group')).toHaveCount(0);
      await setup?.();
      await d.getByRole('button', { name: 'Add step' }).click();
    };
    await add('Download Copies');
    await add('Run Script', () => bulkDialog(app).getByLabel('Script text').fill(SUBJECT_SCRIPT));
    await add('Repair');
    const steps = s.locator('.sequence-step-name');
    // The script's text was typed in, so the step has no script name.
    await expect(steps).toHaveText(['Download Copies', 'Run Script', 'Repair']);
    // Download last.
    await s.getByRole('button', { name: 'Move Download Copies down' }).click();
    await s.getByRole('button', { name: 'Move Download Copies down' }).click();
    await expect(steps).toHaveText(['Run Script', 'Repair', 'Download Copies']);
    await s.getByRole('button', { name: 'Save to Profile' }).click();
    await expect(s.locator('.scripts-row')).toHaveText(['E2E issue set']);

    await s.getByLabel('Choose the files of a set or group').selectOption('all:');
    await s.getByRole('button', { name: 'Run on 2 files' }).click();
    await expect(s.locator('.sequence-log > p')).toHaveText('Done: 2 succeeded.', { timeout: 60_000 });
    const files = s.locator('.sequence-log .batch-results > li');
    await expect(files).toHaveCount(2);
    for (let i = 0; i < 2; i++) await expect(files.nth(i).locator('.sequence-steps-log > li')).toHaveCount(3);
    await expect(files.filter({ hasText: 'plan-rev1.pdf' }).locator('.sequence-steps-log > li').first()).toHaveText('✓ Run Script: 1 markup changed');
    await expect.poll(() => subjects(app, 'plan-rev1.pdf')).toEqual([['rect', 'Checked in bulk']]);
    // The last step downloaded both files.
    await expect.poll(async () => (await app.saved()).map((f) => f.name)).toEqual(['Copies.zip']);
    expect(unzip((await app.saved())[0]!.bytes).map((e) => e.name).sort()).toEqual(['plan-rev1.pdf', 'plan.pdf']);

    // Saved with the profile: there when the window opens again.
    await s.getByRole('button', { name: 'Close' }).click();
    await app.cmd('batch.sequences');
    await expect(sequences(app).locator('.scripts-row.on')).toHaveText('E2E issue set');
    await expect(sequences(app).locator('.sequence-step-name')).toHaveText(['Run Script', 'Repair', 'Download Copies']);

    // Exported as a sequences file with its steps.
    await sequences(app).getByRole('button', { name: 'Export…', exact: true }).click();
    await expect.poll(async () => (await app.saved()).map((f) => f.name)).toEqual(['Copies.zip', 'E2E issue set.json']);
    const file = JSON.parse((await app.saved())[1]!.bytes.toString('utf8'));
    expect(file.format).toBe('redcolumn-bulk-sequences');
    expect(file.sequences.map((q: { name: string; steps: { kind: string }[] }) => [q.name, q.steps.map((x) => x.kind)])).toEqual([['E2E issue set', ['script', 'repair', 'download']]]);
  });

  test('batch.sequences imports a sequences file, leaving out steps it cannot read', async ({ app }) => {
    await app.cmd('batch.sequences');
    const s = sequences(app);
    const text = JSON.stringify({ format: 'redcolumn-bulk-sequences', version: 1, sequences: [{ name: 'Imported set', steps: [{ kind: 'ocr', dpi: 300 }, { kind: 'teleport' }, { kind: 'flatten', recovery: false }] }] });
    await s.getByLabel('Import sequences').setInputFiles({ name: 'sequences.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await expect(s.getByRole('status')).toHaveText('Imported 1 sequence; left out 1 step that could not be read.');
    await expect(s.locator('.scripts-row')).toHaveText(['Imported set']);
    await expect(s.locator('.sequence-step-name')).toHaveText(['OCR · 300 dpi', 'Flatten']);
    // Changing a step opens it with its options.
    await s.getByRole('button', { name: 'Change OCR · 300 dpi' }).click();
    await expect(bulkDialog(app).getByLabel('Resolution')).toHaveValue('300');
    await bulkDialog(app).getByLabel('Resolution').selectOption('150');
    await bulkDialog(app).getByRole('button', { name: 'Save step' }).click();
    await expect(s.locator('.sequence-step-name')).toHaveText(['OCR · 150 dpi', 'Flatten']);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
