import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFHexString, PDFRawStream, PDFRef, PDFString, degrees } from 'pdf-lib';
import { decodePdfStream } from '@nb/markup/inflate';
import { createFields, fillForm, fromCsv, fromXfdf, readForm, removeFields, resetForm, setTabOrder, toCsv, toXfdf, uniqueName, updateField } from './forms.ts';

async function blank(rotate = 0) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 400]);
  if (rotate) p.setRotation(degrees(rotate));
  doc.addPage([600, 400]);
  return doc.save();
}

const box = (x: number, y: number, w = 100, h = 20) => ({ x, y, w, h });

test('fields are created where they were drawn and read back', async () => {
  const bytes = await createFields(await blank(), [
    { type: 'text', name: 'Name', pageIndex: 0, rect: box(50, 40) },
    { type: 'checkbox', name: 'Agree', pageIndex: 0, rect: box(50, 80, 14, 14) },
    { type: 'radio', name: 'Size', pageIndex: 0, rect: box(50, 110, 14, 14), options: ['S'] },
    { type: 'radio', name: 'Size', pageIndex: 0, rect: box(80, 110, 14, 14), options: ['L'] },
    { type: 'dropdown', name: 'Colour', pageIndex: 1, rect: box(50, 40), options: ['Red', 'Blue'] },
    { type: 'list', name: 'Rooms', pageIndex: 1, rect: box(50, 80, 100, 50), options: ['Kitchen', 'Bath'] },
    { type: 'signature', name: 'Sign', pageIndex: 1, rect: box(300, 300, 150, 40) },
  ]);
  const { fields } = await readForm(bytes);
  const by = new Map(fields.map((f) => [f.name, f]));
  assert.deepEqual([...by.keys()].sort(), ['Agree', 'Colour', 'Name', 'Rooms', 'Sign', 'Size']);
  assert.equal(by.get('Name')!.type, 'text');
  assert.deepEqual(by.get('Name')!.widgets, [{ pageIndex: 0, rect: box(50, 40) }]);
  assert.equal(by.get('Size')!.type, 'radio');
  assert.deepEqual(by.get('Size')!.options, ['S', 'L']);
  assert.deepEqual(
    by.get('Size')!.widgets.map((w) => w.onValue),
    ['S', 'L'],
  );
  assert.equal(by.get('Colour')!.widgets[0]!.pageIndex, 1);
  assert.equal(by.get('Sign')!.type, 'signature');
  assert.equal(by.get('Agree')!.value, 'Off');
});

test('widgets on rotated pages come back in page space', async () => {
  const bytes = await createFields(await blank(90), [{ type: 'text', name: 'T', pageIndex: 0, rect: box(30, 50, 80, 20) }]);
  const { fields } = await readForm(bytes);
  assert.deepEqual(fields[0]!.widgets[0]!.rect, box(30, 50, 80, 20));
});

test('widgets on a page turned upside down are turned back so their text reads upright', async () => {
  const mkR = async (rotate: number, type: 'text' | 'button' | 'signature') => {
    const bytes = await createFields(await blank(rotate), [{ type, name: 'T', pageIndex: 0, rect: box(30, 50, 80, 20) }]);
    const doc = await PDFDocument.load(bytes);
    const annots = doc.getPage(0).node.Annots()!;
    const widget = doc.context.lookup(annots.get(0), PDFDict);
    const mk = widget.lookup(PDFName.of('MK'), PDFDict);
    const r = mk?.get(PDFName.of('R'));
    return r === undefined ? 0 : Number(r.toString());
  };
  // /MK /R is the widget's counter-clockwise turn, equal to the page's clockwise /Rotate, so the turns cancel.
  for (const type of ['text', 'button', 'signature'] as const) {
    assert.equal(await mkR(180, type), 180, type);
    assert.equal(await mkR(90, type), 90, type);
    assert.equal(await mkR(0, type), 0, type);
    assert.equal(await mkR(270, type), 270, type);
    // A quarter turn written as -90 or 360 + 90 is the same page as 270 or 90.
    assert.equal(await mkR(-90, type), 270, type);
    assert.equal(await mkR(450, type), 90, type);
    assert.equal(await mkR(360, type), 0, type);
  }
});

test('widgets on pages with a negative or oversized /Rotate land on the drawn box', async () => {
  for (const rotate of [270, -90, 450, 360, -180]) {
    const { fields } = await readForm(await createFields(await blank(rotate), [{ type: 'button', name: 'T', pageIndex: 0, rect: box(30, 50, 80, 20) }]));
    assert.deepEqual(fields[0]!.widgets[0]!.rect, box(30, 50, 80, 20), String(rotate));
  }
});

test('filling sets values, calculates totals and formats them', async () => {
  let bytes = await createFields(await blank(), [
    { type: 'text', name: 'Qty', pageIndex: 0, rect: box(50, 40) },
    { type: 'text', name: 'Price', pageIndex: 0, rect: box(50, 70) },
    { type: 'text', name: 'Total', pageIndex: 0, rect: box(50, 100) },
    { type: 'checkbox', name: 'Paid', pageIndex: 0, rect: box(200, 40, 14, 14) },
    { type: 'dropdown', name: 'Colour', pageIndex: 0, rect: box(200, 70), options: ['Red', 'Blue'] },
  ]);
  bytes = await updateField(bytes, 'Total', { calculation: { op: 'PRD', fields: ['Qty', 'Price'] }, format: { kind: 'number', decimals: 2, separator: true, currency: '$', currencyFirst: true, negativeParens: false }, readOnly: true, tooltip: 'Qty × price' });
  const filled = await fillForm(bytes, { Qty: '3', Price: '1250', Paid: 'Yes', Colour: 'Blue' });
  assert.ok(filled.changed.includes('Total'));
  const { fields, calcOrder } = await readForm(filled.bytes);
  const v = Object.fromEntries(fields.map((f) => [f.name, f]));
  assert.equal(v.Total!.value, '3750');
  assert.deepEqual(v.Total!.calculation, { op: 'PRD', fields: ['Qty', 'Price'] });
  assert.equal(v.Total!.format?.kind, 'number');
  assert.equal(v.Total!.readOnly, true);
  assert.equal(v.Total!.tooltip, 'Qty × price');
  assert.deepEqual(calcOrder, ['Total']);
  assert.equal(v.Paid!.value, 'Yes');
  assert.equal(v.Colour!.value, 'Blue');
  // The returned form is the one the new file reads back as.
  assert.deepEqual(filled.model, await readForm(filled.bytes));
  // The appearance shows the formatted value.
  const doc = await PDFDocument.load(filled.bytes);
  const total = doc.getForm().getTextField('Total');
  const ap = total.acroField.getWidgets()[0]!.getNormalAppearance();
  const stream = doc.context.lookup(ap as PDFRef) as PDFRawStream;
  const text = new TextDecoder('latin1').decode(decodePdfStream(stream));
  const hex = [...'$3,750.00'].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  assert.ok(text.toLowerCase().includes(hex), 'the appearance draws $3,750.00');
  // Reset goes back to empty (and the total with it).
  const reset = await readForm(await resetForm(filled.bytes));
  assert.equal(reset.fields.find((f) => f.name === 'Qty')!.value, '');
  assert.equal(reset.fields.find((f) => f.name === 'Paid')!.value, 'Off');
});

test('renaming, options, removal and tab order', async () => {
  let bytes = await createFields(await blank(), [
    { type: 'text', name: 'A', pageIndex: 0, rect: box(50, 40) },
    { type: 'text', name: 'B', pageIndex: 0, rect: box(50, 70) },
    { type: 'dropdown', name: 'C', pageIndex: 0, rect: box(50, 100), options: ['x'] },
  ]);
  bytes = await updateField(bytes, 'A', { name: 'First', multiline: true, maxLength: 5 });
  bytes = await updateField(bytes, 'C', { options: ['one', 'two'] });
  await assert.rejects(updateField(bytes, 'B', { name: 'First' }));
  bytes = await setTabOrder(bytes, ['C', 'B', 'First']);
  const doc = await PDFDocument.load(bytes);
  const annots = doc.getPage(0).node.Annots()!;
  const names = annots.asArray().map((r) => doc.getForm().getFields().find((f) => f.acroField.getWidgets().some((w) => doc.context.getObjectRef(w.dict) === r))!.getName());
  assert.deepEqual(names, ['C', 'B', 'First']);
  assert.equal(doc.getPage(0).node.get(PDFName.of('Tabs')), PDFName.of('R'));
  const model = await readForm(bytes);
  assert.deepEqual(model.fields.map((f) => f.name), ['C', 'B', 'First']);
  const first = model.fields.find((f) => f.name === 'First')!;
  assert.equal(first.multiline, true);
  assert.equal(first.maxLength, 5);
  assert.deepEqual(model.fields.find((f) => f.name === 'C')!.options, ['one', 'two']);
  const fewer = await readForm(await removeFields(bytes, ['B']));
  assert.deepEqual(fewer.fields.map((f) => f.name).sort(), ['C', 'First']);
  const after = await PDFDocument.load(await removeFields(bytes, ['B']));
  assert.equal((after.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray) as PDFArray).size(), 2);
  void PDFDict;
});

test('form data as XFDF and CSV', async () => {
  const bytes = (await fillForm(await createFields(await blank(), [{ type: 'text', name: 'Note', pageIndex: 0, rect: box(50, 40) }, { type: 'checkbox', name: 'Ok', pageIndex: 0, rect: box(50, 80, 14, 14) }]), { Note: 'A & B, "C"', Ok: 'Yes' })).bytes;
  const { fields } = await readForm(bytes);
  const xfdf = toXfdf(fields, 'form.pdf');
  assert.deepEqual(fromXfdf(xfdf), { Note: 'A & B, "C"', Ok: 'Yes' });
  assert.deepEqual(fromXfdf('<xfdf><fields><field name="a"><field name="b"><value>1</value></field></field><field name="c"><value/></field></fields></xfdf>'), { 'a.b': '1', c: '' });
  assert.deepEqual(fromCsv(toCsv(fields)), { Note: 'A & B, "C"', Ok: 'Yes' });
});

test('uniqueName numbers new fields', () => {
  assert.equal(uniqueName('Text', ['Text1', 'Text2']), 'Text3');
  assert.equal(uniqueName('Name', []), 'Name1');
  assert.equal(uniqueName('Item2', ['Item2']), 'Item22');
});

test('appearance, visibility, default value and validation round-trip, and validation checks values', async () => {
  const { readForm, updateField, validateValue, withDa, parseDa } = await import('./forms.ts');
  assert.equal(withDa('/Helv 0 Tf 0 g', 11, '#ff0000'), '/Helv 11 Tf 1 0 0 rg');
  assert.deepEqual(parseDa('/Helv 9 Tf 0 0 1 rg'), { fontSize: 9, textColor: '#0000ff' });
  const base = await createFields(await blank(), [{ type: 'text', name: 'Qty', pageIndex: 0, rect: { x: 20, y: 20, w: 100, h: 20 } }]);
  let bytes = await updateField(base, 'Qty', { fontSize: 11, textColor: '#ff0000', borderColor: '#0000ff', backgroundColor: '#ffffcc', visibility: 'noPrint', defaultValue: '1', validation: { kind: 'range', min: 1, max: 99 } });
  let f = (await readForm(bytes)).fields[0]!;
  assert.deepEqual([f.fontSize, f.textColor, f.borderColor, f.backgroundColor, f.visibility, f.defaultValue], [11, '#ff0000', '#0000ff', '#ffffcc', 'noPrint', '1']);
  assert.deepEqual(f.validation, { kind: 'range', min: 1, max: 99 });
  assert.equal(validateValue(f, '120'), 'Enter a number of at most 99.');
  assert.equal(validateValue(f, '5'), null);
  bytes = await updateField(bytes, 'Qty', { validation: { kind: 'pattern', pattern: '^[A-Z]-\\d{3}$', message: 'Use a sheet number like A-101' } });
  f = (await readForm(bytes)).fields[0]!;
  assert.equal(validateValue(f, 'A-101'), null);
  assert.equal(validateValue(f, 'a101'), 'Use a sheet number like A-101');
});

test("a field's pattern that repeats a repeat is not run, so a PDF cannot freeze the page", async () => {
  const { validateValue } = await import('./forms.ts');
  // (a+)+ takes exponential time on a long run of a's followed by another letter; it is refused
  // unrun, so even a value it would reject is accepted. The same check without the nesting still runs.
  // Put together from pieces, so this file holds no such pattern itself: the field's is ^(a+)+$.
  const nest = (inner: string, outer: string) => `(${inner})${outer}`;
  const f = { validation: { kind: 'pattern' as const, pattern: `^${nest('a+', '+')}$`, message: 'Only a' } };
  assert.equal(validateValue(f, 'b'), null);
  assert.equal(validateValue({ validation: { ...f.validation, pattern: '^a+$' } }, 'b'), 'Only a');
});

test('button actions are written to the widgets and read back', async () => {
  let bytes = await createFields(await blank(), [{ type: 'button', name: 'Go', pageIndex: 0, rect: box(50, 40, 60, 20) }]);
  assert.equal((await readForm(bytes)).fields[0]!.action, null);
  for (const action of [{ kind: 'url', url: 'https://example.com/spec' }, { kind: 'page', pageIndex: 1 }, { kind: 'reset' }, { kind: 'print' }, { kind: 'submit', url: 'mailto:rfi@example.com' }] as const) {
    bytes = await updateField(bytes, 'Go', { action });
    assert.deepEqual((await readForm(bytes)).fields[0]!.action, action);
  }
  bytes = await updateField(bytes, 'Go', { action: null });
  assert.equal((await readForm(bytes)).fields[0]!.action, null);
});

/** Text fields with scripts in their /AA, as Acrobat writes them (C calculate, F format, K keystroke, V validate). */
async function scripted(fields: Record<string, { C?: string; F?: string; K?: string; V?: string }>, order: string[] = []) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 400]);
  const form = doc.getForm();
  Object.entries(fields).forEach(([name, aa], i) => {
    const f = form.createTextField(name);
    f.addToPage(page, { x: 50, y: 350 - i * 30, width: 150, height: 20 });
    const actions = Object.fromEntries(Object.entries(aa).map(([k, js]) => [k, doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(js!) })]));
    if (Object.keys(actions).length) f.acroField.dict.set(PDFName.of('AA'), doc.context.obj(actions));
  });
  form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj(order.map((n) => form.getField(n).ref)));
  return doc.save();
}

/** The text drawn in a text field's appearance (hex strings decoded). */
async function shown(bytes: Uint8Array, name: string) {
  const doc = await PDFDocument.load(bytes);
  const ap = doc.getForm().getTextField(name).acroField.getWidgets()[0]!.getNormalAppearance();
  const content = new TextDecoder('latin1').decode(decodePdfStream(doc.context.lookup(ap as PDFRef) as PDFRawStream));
  return [...content.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)].map((m) => m[1]!.match(/../g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join('')).join(' ');
}

test("filling runs the form's scripts: custom calculations, formats, keystrokes and validation", async () => {
  const bytes = await scripted(
    {
      Qty: { K: 'AFNumber_Keystroke(0, 0, 0, 0, "", true);' },
      Rate: { K: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' },
      Total: { C: 'event.value = this.getField("Qty").value * this.getField("Rate").value;', F: 'AFNumber_Format(2, 0, 0, 0, "$", true);' },
      Phone: { K: 'AFSpecial_Keystroke(2);', F: 'AFSpecial_Format(2);' },
      Storeys: { V: 'if (event.value > 4) { app.alert("Four storeys at most on this permit."); event.rc = false; }' },
      Balance: { F: 'AFNumber_Format(2, 0, 3, 0, "", true);' },
    },
    ['Total'],
  );
  const model = await readForm(bytes);
  assert.deepEqual(model.fields.find((f) => f.name === 'Total')!.scripts, { calculate: 'event.value = this.getField("Qty").value * this.getField("Rate").value;', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' });
  assert.deepEqual(model.scriptNotes, []);
  // 12 × 37.5 = 450, shown as $450.00; the phone number laid out; the values themselves kept as typed.
  const filled = await fillForm(bytes, { Qty: '12', Rate: '37.5', Phone: '5551234567' }, { validate: true });
  assert.deepEqual(filled.changed.sort(), ['Phone', 'Qty', 'Rate', 'Total']);
  const v = Object.fromEntries(filled.model.fields.map((f) => [f.name, f.value]));
  assert.deepEqual([v.Total, v.Phone], ['450', '5551234567']);
  assert.equal(await shown(filled.bytes, 'Total'), '$450.00');
  assert.equal(await shown(filled.bytes, 'Phone'), '(555) 123-4567');
  // Refused: not a number; too few digits for a phone number; the validate script's own message.
  await assert.rejects(fillForm(bytes, { Qty: 'twelve' }, { validate: true }), /^Error: Qty: The value entered does not match the format of the field \[ Qty \]$/);
  await assert.rejects(fillForm(bytes, { Phone: '12345' }, { validate: true }), /Phone: The value entered does not match/);
  await assert.rejects(fillForm(bytes, { Storeys: '6' }, { validate: true }), /^Error: Storeys: Four storeys at most on this permit\.$/);
  // Red negatives: the appearance is red, the field's own text colour is left as it was.
  const red = await fillForm(bytes, { Balance: '-20' });
  const doc = await PDFDocument.load(red.bytes);
  const balance = doc.getForm().getTextField('Balance');
  const ap = decodePdfStream(doc.context.lookup(balance.acroField.getWidgets()[0]!.getNormalAppearance() as PDFRef) as PDFRawStream);
  assert.match(new TextDecoder('latin1').decode(ap), /1 0 0 rg/);
  assert.equal(await shown(red.bytes, 'Balance'), '(20.00)');
  assert.doesNotMatch(balance.acroField.getDefaultAppearance() ?? '', /1 0 0 rg/);
});

test('script calls outside the supported form API are listed, and alerts from calculations come back', async () => {
  const bytes = await scripted({ A: {}, B: { C: 'event.value = getField("A").value + 1; if (event.value > 10) app.alert("Over ten"); this.submitForm("https://example.com");' } }, ['B']);
  assert.deepEqual((await readForm(bytes)).scriptNotes, [{ field: 'B', event: 'calculate', text: 'not run: this.submitForm()' }]);
  const filled = await fillForm(bytes, { A: '20' });
  // A's value reads as the number 20: 20 + 1 = 21, over ten.
  assert.equal(filled.model.fields.find((f) => f.name === 'B')!.value, '21');
  assert.deepEqual(filled.alerts, ['Over ten']);
  assert.deepEqual(filled.notes.map((n) => n.text), ['not run: this.submitForm()']);
});

test('a format that cannot be drawn leaves the field with its own value and look', async () => {
  // The arrow is not in the font's alphabet, so the appearance cannot be made; the field must not keep the shown text or the red.
  const bytes = await scripted({ Mark: { F: 'event.value = "\u2192 " + event.value; event.target.textColor = color.red;' } });
  const filled = await fillForm(bytes, { Mark: '5' });
  const field = (await PDFDocument.load(filled.bytes)).getForm().getTextField('Mark');
  assert.equal(field.getText(), '5');
  assert.doesNotMatch(field.acroField.getDefaultAppearance() ?? '', /1 0 0 rg/);
});

test('a field whose default appearance is a reference keeps the reference after a coloured format', async () => {
  const bytes = await scripted({ Red: { F: 'event.target.textColor = color.red;' } });
  const doc = await PDFDocument.load(bytes);
  const dict = doc.getForm().getTextField('Red').acroField.dict;
  const ref = doc.context.register(PDFString.of('/Helv 0 Tf 0 g'));
  dict.set(PDFName.of('DA'), ref);
  const filled = await fillForm(await doc.save(), { Red: '5' });
  const after = (await PDFDocument.load(filled.bytes)).getForm().getTextField('Red').acroField.dict.get(PDFName.of('DA'));
  // get, not lookup: the entry is still a reference to the same text, not a copy of it.
  assert.ok(after instanceof PDFRef, 'the /DA entry became a direct value');
});
