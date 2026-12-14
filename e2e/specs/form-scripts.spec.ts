import { PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// fixtures/permit-form.pdf: text fields with Acrobat form scripts (see PLAN.permitForm in make-fixtures.mjs).
const F = (PLAN as unknown as { permitForm: { fields: Record<string, { x: number; y: number; w: number; h: number }> } }).permitForm.fields;
const XFA = (PLAN as unknown as { xfaForm: { placeholder: string; fields: Record<string, string> } }).xfaForm;
// fixtures/xfa-dynamic.pdf: a repeating table of fees, a FormCalc total, script-shown and -hidden sections.
const DYN = (PLAN as unknown as { xfaDynamic: { rows: { item: string; fee: string }[]; total: string; newRow: { fee: string; value: string }; totalAfter: string; shown: string; hidden: string } }).xfaDynamic;

/** The middle of a field's box on the page. */
const centre = (name: string): [number, number] => [F[name]!.x + F[name]!.w / 2, F[name]!.y + F[name]!.h / 2];

/** A pattern matching `text` exactly (field names may hold [, ] and .). */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A field's value, as the Forms panel lists it. */
const panelValue = (app: App, name: string) => app.page.locator('.forms-panel .form-fields li').filter({ has: app.page.locator('.field-name', { hasText: new RegExp(` ${literal(name)}$`) }) }).locator('input[type=text]');

/** A field's row in the Forms panel, by its exact name. */
const panelRow = (app: App, name: string) => app.page.locator('.forms-panel .form-fields li').filter({ has: app.page.locator('.field-name', { hasText: new RegExp(` ${literal(name)}$`) }) });

/** Clicks a field on the page and types into it, as a person would; Enter keeps the value. */
async function type(app: App, name: string, text: string) {
  await app.clicks([centre(name)]);
  const editor = app.page.locator('.field-editor');
  await expect(editor).toBeFocused();
  await editor.press('ControlOrMeta+a');
  await app.page.keyboard.type(text);
  return editor;
}

/** The text a saved field's appearance draws (what every PDF reader shows). */
async function drawn(bytes: Uint8Array, name: string) {
  const doc = await PDFDocument.load(bytes);
  const ap = doc.getForm().getTextField(name).acroField.getWidgets()[0]!.getNormalAppearance();
  const content = new TextDecoder('latin1').decode(decodePDFRawStream(doc.context.lookup(ap as PDFRef) as PDFRawStream).decode());
  return [...content.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)].map((m) => Buffer.from(m[1]!, 'hex').toString('latin1')).join(' ');
}

test.describe('form scripts', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('permit-form.pdf');
    await app.cmd('tools.forms');
  });

  test('a number field takes only a number, and shows it formatted as money', async ({ app }) => {
    const editor = await type(app, 'Fee', '12a3.5');
    // AFNumber_Keystroke refuses the letter as it is typed.
    await expect(editor).toHaveValue('123.5');
    await editor.press('Enter');
    await expect(panelValue(app, 'Fee')).toHaveValue('123.5');
    const before = (await app.saved()).length;
    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
    // AFNumber_Format(2, 0, 0, 0, "$", true): 123.5 → $123.50.
    expect(await drawn((await app.saved()).at(-1)!.bytes, 'Fee')).toBe('$123.50');
  });

  test('a custom calculate script works out the total, and its call to open a web page is listed, not run', async ({ app }) => {
    await (await type(app, 'Qty', '4')).press('Enter');
    await expect(panelValue(app, 'Qty')).toHaveValue('4');
    await (await type(app, 'Rate', '250.5')).press('Enter');
    // Total = Qty × Rate = 4 × 250.5 = 1002, which is over 1000, so the script asks for app.launchURL.
    await expect(panelValue(app, 'Total')).toHaveValue('1002');
    await expect(panelValue(app, 'Total')).toBeDisabled();
    const notes = app.page.locator('.forms-panel .script-notes');
    await expect(notes.locator('summary')).toHaveText("1 part of the form's scripts is not run");
    await expect(notes.locator('li')).toHaveText('Total · Calculate: not run: app.launchURL()');
  });

  test('a range check refuses a value out of range with the form\'s message', async ({ app }) => {
    await (await type(app, 'Storeys', '7')).press('Enter');
    await expect(app.errorBar()).toContainText('Storeys: Invalid value: must be greater than or equal to 1 and less than or equal to 4.');
    await expect(panelValue(app, 'Storeys')).toHaveValue('');
    await (await type(app, 'Storeys', '3')).press('Enter');
    await expect(panelValue(app, 'Storeys')).toHaveValue('3');
  });

  test('a date that does not exist is refused; a phone number keeps its digits', async ({ app }) => {
    await (await type(app, 'Start', '02/30/2026')).press('Enter');
    await expect(app.errorBar()).toContainText('Invalid date/time: please ensure that the date/time exists. Field [ Start ] should match format mm/dd/yyyy');
    const phone = await type(app, 'Phone', '555-123-4567x');
    // The x is not a digit: refused as typed.
    await expect(phone).toHaveValue('555-123-4567');
    await phone.press('Enter');
    await expect(panelValue(app, 'Phone')).toHaveValue('555-123-4567');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});

test.describe('XFA forms', () => {
  test('tools.xfaToPages lays a dynamic XFA form out as pages with fields filled in from its data', async ({ app }) => {
    await app.open('xfa-form.pdf');
    await expect(app.notice()).toContainText('This is a dynamic XFA form, which only Adobe Acrobat lays out.');
    await app.cmd('tools.forms');
    await expect(app.page.locator('.forms-panel .xfa-note')).toContainText('This is a dynamic XFA form');
    await app.cmd('tools.xfaToPages');
    await expect(app.notice()).toHaveText('Converted the XFA form to 1 page with 2 fields.', { timeout: 20_000 });
    await expect(app.page.locator('.forms-panel .field-name')).toHaveText(['Text permit.Applicant', 'Check Box permit.Approved']);
    await expect(panelValue(app, 'permit.Applicant')).toHaveValue(XFA.fields['permit.Applicant']!);
    await expect(app.page.locator('.forms-panel .form-fields li').filter({ hasText: 'permit.Approved' }).locator('input[type=checkbox]')).toBeChecked();
    await expect(app.page.locator('.forms-panel .xfa-note')).toHaveCount(0);
    // The placeholder page is gone: the saved file is one page drawn from the form's design, with no XFA left.
    const before = (await app.saved()).length;
    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
    const doc = await PDFDocument.load((await app.saved()).at(-1)!.bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.catalog.has(PDFName.of('NeedsRendering'))).toBe(false);
    expect(doc.getForm().getFields().map((f) => f.getName())).toEqual(['permit.Applicant', 'permit.Approved']);
    expect(app.errors).toEqual([]);
  });

  test('a dynamic XFA form with scripts: a row per data row plus one a script adds, a FormCalc total that keeps adding up, a section a script shows and one it hides', async ({ app }) => {
    await app.open('xfa-dynamic.pdf');
    await app.cmd('tools.forms');
    await app.cmd('tools.xfaToPages');
    // Commercial, 3 rows of Item and Fee, Total, and Owner: 1 + 6 + 1 + 1 = 9 fields. Tenant is in the hidden section.
    await expect(app.notice()).toHaveText('Converted the XFA form to 1 page with 9 fields.', { timeout: 20_000 });
    await expect(panelRow(app, 'fees.Items.Row.Item').locator('input[type=text]')).toHaveValue(DYN.rows[0]!.item);
    await expect(panelRow(app, 'fees.Items.Row[1].Fee').locator('input[type=text]')).toHaveValue(DYN.rows[1]!.fee);
    // The third row is the blank one the initialize script added.
    await expect(panelRow(app, DYN.newRow.fee).locator('input[type=text]')).toHaveValue('');
    const total = panelRow(app, 'fees.Total').locator('input[type=text]');
    await expect(total).toHaveValue(DYN.total);
    await expect(total).toBeDisabled();
    // Shown: the Residential section (hidden in the template, shown by the script); hidden: Business.
    await expect(panelRow(app, DYN.shown)).toHaveCount(1);
    await expect(panelRow(app, DYN.hidden)).toHaveCount(0);
    // Fill the new row: the total adds it.
    const fee = panelRow(app, DYN.newRow.fee).locator('input[type=text]');
    await fee.fill(DYN.newRow.value);
    await fee.press('Enter');
    await expect(total).toHaveValue(DYN.totalAfter);
    const before = (await app.saved()).length;
    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
    const doc = await PDFDocument.load((await app.saved()).at(-1)!.bytes);
    expect(doc.getForm().getTextField('fees.Total').getText()).toBe(DYN.totalAfter);
    expect(doc.getForm().getTextField(DYN.newRow.fee).getText()).toBe(DYN.newRow.value);
    expect(app.errors).toEqual([]);
  });
});
