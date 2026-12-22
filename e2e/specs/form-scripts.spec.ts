import { PDFDocument, PDFRawStream, PDFRef } from 'pdf-lib';
import { decodePdfStream } from '../../packages/markup/src/inflateBounded.ts';
import { escapeRegExp } from '../../scripts/lib/safe-node.mjs';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// fixtures/permit-form.pdf: text fields with Acrobat form scripts (see PLAN.permitForm in make-fixtures.mjs).
const F = (PLAN as unknown as { permitForm: { fields: Record<string, { x: number; y: number; w: number; h: number }> } }).permitForm.fields;

/** The middle of a field's box on the page. */
const centre = (name: string): [number, number] => [F[name]!.x + F[name]!.w / 2, F[name]!.y + F[name]!.h / 2];

/** A field's value, as the Forms panel lists it. */
const panelValue = (app: App, name: string) => app.page.locator('.forms-panel .form-fields li').filter({ has: app.page.locator('.field-name', { hasText: new RegExp(` ${escapeRegExp(name)}$`) }) }).locator('input[type=text]');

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
  const content = new TextDecoder('latin1').decode(decodePdfStream(doc.context.lookup(ap as PDFRef) as PDFRawStream));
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

  test('Enter during an IME composition only confirms it, and leaving the field keeps the composed text', async ({ app }) => {
    const editor = await type(app, 'Qty', '');
    // Chromium's CDP cannot drive an IME here, so the composition events are dispatched by hand, in the order a browser sends them.
    await editor.evaluate((el: HTMLInputElement) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      set.call(el, '42');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: '42' }));
      // The IME's own Enter: keyCode 229, isComposing.
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });
    // Not committed: the editor is still there and shows the composition.
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue('42');
    // Leaving the field before compositionend keeps what was composed.
    await editor.evaluate((el: HTMLInputElement) => el.blur());
    await expect(panelValue(app, 'Qty')).toHaveValue('42');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
