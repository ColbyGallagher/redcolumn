import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { layoutXfa, xfaLength, xfaOf, xfaPackets, xfaToPdf } from './xfa.ts';
import { fillForm, readForm } from './forms.ts';

const TEMPLATE = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
  <subform name="permit" layout="tb">
    <pageSet><pageArea name="Page1"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium stock="letter" short="8.5in" long="11in"/></pageArea></pageSet>
    <draw name="Heading" w="7.5in" h="24pt"><font size="16pt" weight="bold"/><value><text>Building Permit Application</text></value></draw>
    <field name="Applicant" w="5in" h="20pt"><ui><textEdit/></ui><font size="10pt"/><caption reserve="1.5in"><value><text>Applicant</text></value></caption><value><text>nobody</text></value></field>
    <field name="Approved" w="2in" h="16pt"><ui><checkButton/></ui><items><integer>1</integer><integer>0</integer></items><caption reserve="1in"><value><text>Approved</text></value></caption></field>
    <subform name="Site" layout="position" w="7.5in" h="1in">
      <field name="Lot" x="0" y="10pt" w="2in" h="20pt"><ui><choiceList/></ui><items><text>A</text><text>B</text></items></field>
      <draw name="Box" x="3in" y="0" w="1in" h="0.5in"><value><rectangle/></value></draw>
    </subform>
    <field name="Hidden" presence="hidden" w="1in" h="20pt"><ui><textEdit/></ui></field>
  </subform>
</template>`;
const DATA = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><permit><Applicant>Ada Builder</Applicant><Approved>1</Approved><Site><Lot>B</Lot></Site></permit></xfa:data></xfa:datasets>`;

/** A PDF with XFA packets: dynamic (NeedsRendering, no fields) or static (with an AcroForm field). */
async function xfaPdf(kind: 'dynamic' | 'static') {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const stream = (text: string) => doc.context.register(doc.context.flateStream(text));
  const form = doc.getForm();
  if (kind === 'static') form.createTextField('permit.Applicant').addToPage(page, { x: 144, y: 700, width: 252, height: 20 });
  form.acroForm.dict.set(PDFName.of('XFA'), doc.context.obj([PDFString.of('template'), stream(TEMPLATE), PDFString.of('datasets'), stream(DATA)]));
  if (kind === 'dynamic') doc.catalog.set(PDFName.of('NeedsRendering'), doc.context.obj(true));
  // pdf-lib would drop the XFA while it updates the fields' appearances.
  return doc.save({ updateFieldAppearances: false });
}

test('lengths: inches, millimetres, centimetres and points', () => {
  assert.equal(xfaLength('1in'), 72);
  assert.equal(xfaLength('25.4mm'), 72);
  assert.equal(xfaLength('2.54cm'), 72);
  assert.equal(xfaLength('10pt'), 10);
  assert.equal(xfaLength('12'), 12);
  assert.equal(xfaLength(undefined, 5), 5);
});

test('XFA forms are found, as static or dynamic, and their packets read', async () => {
  const dynamic = await PDFDocument.load(await xfaPdf('dynamic'));
  assert.deepEqual(xfaOf(dynamic), { kind: 'dynamic' });
  assert.deepEqual([...xfaPackets(dynamic).keys()], ['template', 'datasets']);
  assert.match(xfaPackets(dynamic).get('template')!, /Building Permit Application/);
  assert.deepEqual(xfaOf(await PDFDocument.load(await xfaPdf('static'))), { kind: 'static' });
  const plain = await PDFDocument.create();
  plain.addPage();
  assert.equal(xfaOf(plain), null);
});

test('a static XFA form fills in through its standard fields, and the XFA part goes when it changes', async () => {
  const bytes = await xfaPdf('static');
  assert.deepEqual((await readForm(bytes)).xfa, { kind: 'static' });
  const filled = await fillForm(bytes, { 'permit.Applicant': 'Bo Mason' });
  const doc = await PDFDocument.load(filled.bytes);
  assert.equal(xfaOf(doc), null, 'Acrobat would show the XFA data, not the value written');
  assert.equal(doc.catalog.has(PDFName.of('NeedsRendering')), false);
  assert.equal(doc.getForm().getTextField('permit.Applicant').getText(), 'Bo Mason');
  // A dynamic form keeps its XFA through a change to its (few) standard fields: without it there is no form.
  const dynamic = await fillForm(await xfaPdf('dynamic'), {});
  assert.deepEqual(xfaOf(await PDFDocument.load(dynamic.bytes)), { kind: 'dynamic' });
  assert.match(xfaPackets(await PDFDocument.load(dynamic.bytes)).get('template')!, /Building Permit Application/);
});

test('the template lays out: flowed one under another, positioned by x and y, captions beside fields, data filled in', () => {
  const [page, ...more] = layoutXfa(TEMPLATE, DATA);
  assert.equal(more.length, 0);
  assert.deepEqual([page!.width, page!.height], [612, 792]);
  const items = page!.items;
  // Heading at the content area's corner (0.5in = 36), 7.5in = 540 wide, 24 tall, 16 pt bold.
  assert.deepEqual(items[0], { kind: 'text', x: 36, y: 36, w: 540, h: 24, text: 'Building Permit Application', size: 16, align: 'left', bold: true });
  // Applicant under it (y 36 + 24 = 60): its caption takes 1.5in = 108, the field the rest of 5in = 360 - 108 = 252.
  assert.deepEqual(items[1], { kind: 'text', x: 36, y: 60, w: 108, h: 20, text: 'Applicant', size: 10, align: 'left', bold: false });
  assert.deepEqual(items[2], { kind: 'field', name: 'permit.Applicant', ui: 'text', x: 144, y: 60, w: 252, h: 20, value: 'Ada Builder', options: [], size: 10, multiline: false });
  // Approved under that (y 60 + 20 = 80): a box of 10 + 4 = 14 pt after a 1in caption, centred in 16 pt: y 81. Data 1 is on.
  const approved = items.find((i) => i.kind === 'field' && i.name === 'permit.Approved');
  assert.deepEqual(approved, { kind: 'field', name: 'permit.Approved', ui: 'check', x: 108, y: 81, w: 14, h: 14, value: 'Yes', options: [], size: 10, multiline: false });
  // Site at y 80 + 16 = 96, positioned inside: Lot 10pt down, the box 3in = 216 across.
  const lot = items.find((i) => i.kind === 'field' && i.name === 'permit.Site.Lot');
  assert.deepEqual(lot, { kind: 'field', name: 'permit.Site.Lot', ui: 'choice', x: 36, y: 106, w: 144, h: 20, value: 'B', options: ['A', 'B'], size: 10, multiline: false });
  assert.ok(items.some((i) => i.kind === 'box' && i.x === 252 && i.y === 96 && i.w === 72 && i.h === 36));
  // Hidden fields are left out.
  assert.ok(!items.some((i) => i.kind === 'field' && i.name.includes('Hidden')));
});

test('a long flow goes on to new pages', () => {
  const rows = Array.from({ length: 40 }, (_, i) => `<field name="Row${i}" w="3in" h="0.5in"><ui><textEdit/></ui></field>`).join('');
  const tpl = `<template><subform name="f" layout="tb"><pageSet><pageArea><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium short="8.5in" long="11in"/></pageArea></pageSet>${rows}</subform></template>`;
  const pages = layoutXfa(tpl);
  // 10in of content area holds 20 rows of 0.5in: 40 rows make 2 pages.
  assert.equal(pages.length, 2);
  assert.equal(pages[1]!.items.filter((i) => i.kind === 'field')[0]!.y, 36);
});

test('a dynamic XFA form converts to ordinary pages and fields, filled from its data', async () => {
  const out = await xfaToPdf(await xfaPdf('dynamic'));
  assert.ok(out);
  assert.equal(out.pages, 1);
  assert.equal(out.fields, 3);
  const form = await readForm(out.bytes);
  assert.equal(form.xfa, null);
  const v = Object.fromEntries(form.fields.map((f) => [f.name, [f.type, f.value]]));
  assert.deepEqual(v, { 'permit.Applicant': ['text', 'Ada Builder'], 'permit.Approved': ['checkbox', 'Yes'], 'permit.Site.Lot': ['dropdown', 'B'] });
  // Applicant's box: page y 60, 20 tall → PDF y 792 - 80 = 712.
  const applicant = form.fields.find((f) => f.name === 'permit.Applicant')!;
  assert.deepEqual(applicant.widgets[0]!.rect, { x: 144, y: 60, w: 252, h: 20 });
});
