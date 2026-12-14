import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { convertXfa, xfaToPdf } from './xfa.ts';
import { MAX_FORM_NODES, XfaForm, occurOf, readData, readTemplate, splitSom } from './xfaForm.ts';
import { runXfaScripts } from './xfaScripts.ts';
import { fillForm, readForm } from './forms.ts';
import { parseXml } from './xfaXml.ts';
import { richLines } from './xfaLayout.ts';

const PAGE = `<pageSet><pageArea name="P"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium short="8.5in" long="11in"/></pageArea></pageSet>`;
const tpl = (body: string, layout = 'tb') => `<template><subform name="f" layout="${layout}">${PAGE}${body}</subform></template>`;
const data = (body: string) => `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><f>${body}</f></xfa:data></xfa:datasets>`;
const form = (body: string, d = '') => new XfaForm(readTemplate(tpl(body))!, readData(d ? data(d) : ''));
const text = (name: string, extra = '', h = '20pt') => `<field name="${name}" w="2in" h="${h}"${extra}><ui><textEdit/></ui></field>`;
const num = (name: string, extra = '') => `<field name="${name}" w="1in" h="20pt"${extra}><ui><numericEdit/></ui><value><decimal/></value></field>`;
const js = (activity: string, src: string) => `<event activity="${activity}"><script contentType="application/x-javascript">${src}</script></event>`;
const fieldsOf = (pages: ReturnType<typeof convertXfa> & object) => pages.pages.flatMap((p) => p.items).filter((i) => i.kind === 'field');

test('occur: min, max and initial, with defaults', () => {
  const at = (s: string) => occurOf(parseXml(`<subform>${s}</subform>`).children[0]!);
  assert.deepEqual(at(''), { min: 1, max: 1, initial: 1 });
  assert.deepEqual(at('<occur min="0" max="-1"/>'), { min: 0, max: -1, initial: 0 });
  assert.deepEqual(at('<occur min="1" max="5" initial="3"/>'), { min: 1, max: 5, initial: 3 });
  // initial is kept between min and max.
  assert.deepEqual(at('<occur min="2" max="4" initial="9"/>'), { min: 2, max: 4, initial: 4 });
});

test('SOM expressions split into names with indices', () => {
  assert.deepEqual(splitSom('Table.Row[*].Amount'), [
    { name: 'Table', index: null, deep: false },
    { name: 'Row', index: '*', deep: false },
    { name: 'Amount', index: null, deep: false },
  ]);
  assert.deepEqual(splitSom('$..Total[2]'), [
    { name: '$', index: null, deep: false },
    { name: 'Total', index: 2, deep: true },
  ]);
});

const ROW = `<subform name="Row" layout="row"><occur min="1" max="10"/>${text('Item')}${num('Amount')}</subform>`;

test('a repeating subform gets one instance per data row, each with its own values', () => {
  const f = form(`<subform name="Items" layout="tb">${ROW}</subform>`, '<Items><Row><Item>Nails</Item><Amount>4.5</Amount></Row><Row><Item>Lumber</Item><Amount>120</Amount></Row><Row><Item>Paint</Item></Row></Items>');
  const items = f.root.children[0]!;
  assert.equal(items.children.length, 3);
  assert.deepEqual(
    items.children.map((r) => r.children.map((c) => c.value)),
    [
      ['Nails', 4.5],
      ['Lumber', 120],
      ['Paint', null],
    ],
  );
  // With no data rows: min instances (here 1), empty.
  const empty = form(`<subform name="Items" layout="tb">${ROW}</subform>`);
  assert.equal(empty.root.children[0]!.children.length, 1);
  // More data rows than max: max instances.
  const rows = Array.from({ length: 12 }, (_, i) => `<Row><Amount>${i}</Amount></Row>`).join('');
  assert.equal(form(`<subform name="Items" layout="tb">${ROW}</subform>`, `<Items>${rows}</Items>`).root.children[0]!.children.length, 10);
});

test('SOM: Row[*].Amount, Row[1], the instance in scope, and ..name', () => {
  const f = form(`<subform name="Items" layout="tb">${ROW}</subform>${num('Total')}`, '<Items><Row><Amount>1</Amount></Row><Row><Amount>2</Amount></Row></Items>');
  const total = f.root.children[1]!;
  assert.deepEqual(f.resolve(total, 'Items.Row[*].Amount').map((n) => n.value), [1, 2]);
  assert.deepEqual(f.resolve(total, 'Items.Row[1].Amount').map((n) => n.value), [2]);
  // Row is not a child of Total's subform or of any of its ancestors: not in scope.
  assert.deepEqual(f.resolve(total, 'Row[1].Amount'), []);
  assert.deepEqual(f.resolve(total, '$form..Amount[*]').map((n) => n.value), [1, 2]);
  assert.deepEqual(f.resolve(total, '..Amount[*]').map((n) => n.value), [1, 2]);
  // From inside the second row, Amount is that row's.
  const secondItem = f.root.children[0]!.children[1]!.children[0]!;
  assert.deepEqual(f.resolve(secondItem, 'Amount').map((n) => n.value), [2]);
  assert.equal(f.somExpression(secondItem), 'xfa[0].form[0].f[0].Items[0].Row[1].Item[0]');
});

test('FormCalc: a total of a repeating table, recalculated from the data', () => {
  const calc = `<calculate><script>Sum(Items.Row[*].Amount)</script></calculate>`;
  const f = form(`<subform name="Items" layout="tb">${ROW}</subform>${num('Total').replace('</field>', `${calc}</field>`)}`, '<Items><Row><Amount>4.5</Amount></Row><Row><Amount>120</Amount></Row><Row/></Items>');
  runXfaScripts(f);
  // 4.5 + 120, the empty row skipped
  assert.equal(f.root.children[1]!.value, 124.5);
});

test('JavaScript: initialize adds instances, presence hides a section, messageBox is reported', () => {
  const init = js('initialize', `_Row.addInstance(1); _Row.addInstance(1); Notes.presence = Commercial.rawValue == 1 ? "visible" : "hidden"; xfa.host.messageBox("Ready: " + _Row.count + " rows");`);
  const body = `<subform name="Items" layout="tb">${init}${ROW}<subform name="Notes" layout="tb">${text('Note')}</subform>${text('Commercial')}</subform>`;
  const f = form(body, '<Items><Commercial>0</Commercial></Items>');
  const r = runXfaScripts(f);
  const items = f.root.children[0]!;
  // 1 (min) + 2 added
  assert.equal(items.children.filter((c) => c.name === 'Row').length, 3);
  assert.equal(items.children.find((c) => c.name === 'Notes')!.presence, 'hidden');
  assert.deepEqual(r.messages, ['Ready: 3 rows']);
  assert.deepEqual(r.notes, []);
  // Commercial = 1 shows it.
  const g = form(body, '<Items><Commercial>1</Commercial></Items>');
  runXfaScripts(g);
  assert.equal(g.root.children[0]!.children.find((c) => c.name === 'Notes')!.presence, 'visible');
});

test('JavaScript calculate: the last expression is the value; resolveNode and rawValue', () => {
  const calc = `<calculate><script contentType="application/x-javascript">var q = xfa.resolveNode("Qty").rawValue; q * Price.rawValue</script></calculate>`;
  const f = form(`${num('Qty')}${num('Price')}${num('Line').replace('</field>', `${calc}</field>`)}`, '<Qty>3</Qty><Price>2.25</Price>');
  runXfaScripts(f);
  // 3 * 2.25
  assert.equal(f.root.children[2]!.value, 6.75);
});

test('validate scripts that fail are reported with their message', () => {
  const v = `<validate><script contentType="application/x-javascript">this.rawValue &lt;= 100</script><message><text name="scriptTest">At most 100.</text></message></validate>`;
  const c = convertXfa(tpl(num('Pct').replace('</field>', `${v}</field>`)), data('<Pct>150</Pct>'))!;
  assert.deepEqual(c.invalid, [{ field: 'f.Pct', message: 'At most 100.' }]);
});

test('script errors and unsupported calls are noted, not fatal', () => {
  const c = convertXfa(tpl(text('A').replace('</field>', `${js('initialize', 'this.fillColor = "255,0,0"; nosuch.call();')}</field>`)))!;
  assert.ok(c.notes.some((n) => n.node === 'A' && /stopped/.test(n.text)), JSON.stringify(c.notes));
});

test('presence: hidden and inactive take no space, invisible takes its space but is not drawn', () => {
  const at = (presence: string) => {
    const c = convertXfa(tpl(`${text('A')}<field name="B" presence="${presence}" w="2in" h="30pt"><ui><textEdit/></ui></field>${text('C')}`))!;
    return fieldsOf(c).map((i) => [i.kind === 'field' && i.name, i.y]);
  };
  // A at 36, then B (30 tall) if it takes space, then C.
  assert.deepEqual(at('visible'), [['f.A', 36], ['f.B', 56], ['f.C', 86]]);
  assert.deepEqual(at('hidden'), [['f.A', 36], ['f.C', 56]]);
  assert.deepEqual(at('inactive'), [['f.A', 36], ['f.C', 56]]);
  assert.deepEqual(at('invisible'), [['f.A', 36], ['f.C', 86]]);
});

test('a table: rows of cells in the column widths, colSpan, -1 sharing what is left', () => {
  const cell = (n: string, extra = '') => `<field name="${n}" h="18pt"${extra}><ui><textEdit/></ui></field>`;
  const table = `<subform name="T" layout="table" columnWidths="1in 2in -1" w="6in">
    <subform name="H" layout="row">${cell('A')}${cell('B', ' colSpan="2"')}</subform>
    <subform name="R" layout="row">${cell('C')}${cell('D')}${cell('E')}</subform>
  </subform>`;
  const c = convertXfa(tpl(table))!;
  const at = Object.fromEntries(fieldsOf(c).map((i) => [i.kind === 'field' && i.name, i.kind === 'field' && [i.x, i.y, i.w]]));
  // Columns: 72, 144 and what is left of 6in (432 - 216 = 216). B spans the last two: 360.
  assert.deepEqual(at['f.T.H.A'], [36, 36, 72]);
  assert.deepEqual(at['f.T.H.B'], [108, 36, 360]);
  assert.deepEqual(at['f.T.R.C'], [36, 54, 72]);
  assert.deepEqual(at['f.T.R.D'], [108, 54, 144]);
  assert.deepEqual(at['f.T.R.E'], [252, 54, 216]);
});

test('pagination: a long table splits between rows and repeats its header row (overflow leader) on each page', () => {
  const rows = Array.from({ length: 30 }, (_, i) => `<Row><Amount>${i + 1}</Amount></Row>`).join('');
  const row = `<subform name="Row" layout="row"><occur min="1" max="-1"/>${num('Amount').replace('h="20pt"', 'h="0.5in"')}</subform>`;
  const header = `<subform name="Header" layout="row"><draw name="Hd" w="1in" h="0.5in"><value><text>Amount</text></value></draw></subform>`;
  const table = `<subform name="Items" layout="table" columnWidths="1in"><overflow leader="Header"/>${header}${row}</subform>`;
  const c = convertXfa(tpl(table), data(`<Items>${rows}</Items>`))!;
  // 10in of page holds 20 half-inch rows: the header and 19 rows on page 1; the header and 11 rows on page 2.
  assert.equal(c.pages.length, 2);
  const per = c.pages.map((p) => p.items.filter((i) => i.kind === 'field').length);
  assert.deepEqual(per, [19, 11]);
  for (const p of c.pages) {
    const head = p.items.find((i) => i.kind === 'text' && i.text === 'Amount');
    assert.ok(head?.kind === 'text' && head.y === 36, 'the header is at the top of each page');
  }
  // Page 2 goes on from row 20, under the header.
  const first = c.pages[1]!.items.find((i) => i.kind === 'field')!;
  assert.deepEqual([first.kind === 'field' && first.value, first.kind === 'field' && first.y], ['20', 72]);
});

test('pagination: an overflow trailer goes at the bottom of each page the table leaves', () => {
  const rows = Array.from({ length: 25 }, () => `<Row/>`).join('');
  const row = `<subform name="Row" layout="tb"><occur min="1" max="-1"/>${text('X', '', '0.5in')}</subform>`;
  const trailer = `<subform name="More" layout="tb"><draw name="M" w="2in" h="0.5in"><value><text>Continued</text></value></draw></subform>`;
  const c = convertXfa(tpl(`<subform name="Items" layout="tb"><overflow trailer="More"/>${row}</subform>${trailer}`), data(`<Items>${rows}</Items>`))!;
  // Page 1: 19 rows (9.5in) and the trailer (0.5in); page 2: the other 6 rows, no trailer.
  assert.equal(c.pages.length, 2);
  assert.equal(c.pages[0]!.items.filter((i) => i.kind === 'field').length, 19);
  const t = c.pages[0]!.items.find((i) => i.kind === 'text' && i.text === 'Continued');
  assert.ok(t?.kind === 'text' && t.y === 36 + 19 * 36);
  assert.ok(!c.pages[1]!.items.some((i) => i.kind === 'text' && i.text === 'Continued'));
});

test('page areas: breakBefore a named page area, and each page area\'s own content on its pages', () => {
  const pageSet = `<pageSet>
    <pageArea name="First"><occur max="1"/><contentArea x="1in" y="1in" w="6.5in" h="9in"/><medium short="8.5in" long="11in"/><draw name="Hd" x="1in" y="0.25in" w="3in" h="12pt"><value><text>FIRST</text></value></draw></pageArea>
    <pageArea name="Rest"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium short="8.5in" long="11in" orientation="landscape"/></pageArea>
  </pageSet>`;
  const body = `${text('A')}<subform name="S" layout="tb"><breakBefore targetType="pageArea" target="Rest"/>${text('B')}</subform>`;
  const c = convertXfa(`<template><subform name="f" layout="tb">${pageSet}${body}</subform></template>`)!;
  assert.equal(c.pages.length, 2);
  assert.deepEqual([c.pages[0]!.width, c.pages[1]!.width], [612, 792]);
  assert.ok(c.pages[0]!.items.some((i) => i.kind === 'text' && i.text === 'FIRST' && i.x === 72 && i.y === 18));
  assert.ok(!c.pages[1]!.items.some((i) => i.kind === 'text' && i.text === 'FIRST'));
  const b = c.pages[1]!.items.find((i) => i.kind === 'field')!;
  assert.deepEqual([b.kind === 'field' && b.name, b.kind === 'field' && b.x, b.kind === 'field' && b.y], ['f.S.B', 36, 36]);
});

test('rich text: bold and italic runs, paragraphs, a font size', () => {
  const ex = parseXml(`<exData contentType="text/html"><body xmlns="http://www.w3.org/1999/xhtml"><p>Fee is <b>due</b> now</p><p style="text-align:center"><i>Office use</i> <span style="font-size:14pt;font-weight:bold">only</span></p></body></exData>`).children[0]!;
  const lines = richLines(ex, 500, 10, false, false, 'left');
  assert.deepEqual(
    lines.map((l) => [l.align, l.runs.map((r) => [r.text, r.bold, r.italic, r.size])]),
    [
      ['left', [['Fee is ', false, false, 10], ['due ', true, false, 10], ['now', false, false, 10]]],
      ['center', [['Office use ', false, true, 10], ['only', true, false, 14]]],
    ],
  );
  // A line is as tall as its biggest text: 14 * 1.2.
  assert.equal(lines[1]!.height, 14 * 1.2);
});

/** A 1 x 1 PNG (red), base64. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

test('images in draws are drawn, fitted in their box', () => {
  const c = convertXfa(tpl(`<draw name="Logo" w="2in" h="1in"><value><image contentType="image/png">${PNG}</image></value></draw>`))!;
  const img = c.pages[0]!.items.find((i) => i.kind === 'image');
  // A square image fitted in 144 x 72: 72 x 72.
  assert.ok(img && img.kind === 'image');
  assert.deepEqual([img.x, img.y, img.w, img.h, img.format], [36, 36, 72, 72, 'png']);
});

/** A dynamic XFA PDF from a template and data. */
async function dynamicPdf(template: string, datasets: string) {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const stream = (t: string) => doc.context.register(doc.context.flateStream(t));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: [PDFString.of('template'), stream(template), PDFString.of('datasets'), stream(datasets)] }));
  doc.catalog.set(PDFName.of('NeedsRendering'), doc.context.obj(true));
  return doc.save();
}

test('converted, the total keeps calculating: FormCalc and JavaScript calculations become field scripts', async () => {
  const row = `<subform name="Row" layout="row"><occur min="1" max="-1"/>${num('Amount')}</subform>`;
  const fc = num('Total').replace('</field>', '<calculate><script>Sum(Items.Row[*].Amount)</script></calculate></field>');
  const jsTotal = num('Double').replace('</field>', '<calculate><script contentType="application/x-javascript">Total.rawValue * 2</script></calculate></field>');
  const pdf = await dynamicPdf(tpl(`<subform name="Items" layout="tb">${row}</subform>${fc}${jsTotal}`), data('<Items><Row><Amount>10</Amount></Row><Row><Amount>5</Amount></Row></Items>'));
  const out = (await xfaToPdf(pdf))!;
  const model = await readForm(out.bytes);
  const value = (m: typeof model, n: string) => m.fields.find((f) => f.name === n)!.value;
  assert.equal(value(model, 'f.Total'), '15');
  assert.equal(value(model, 'f.Double'), '30');
  assert.deepEqual(model.scriptNotes, []);
  // Filling a row in the converted form recalculates both: (7 + 5) and 2 * 12.
  const filled = await fillForm(out.bytes, { 'f.Items.Row.Amount': '7' });
  assert.equal(value(filled.model, 'f.Total'), '12');
  assert.equal(value(filled.model, 'f.Double'), '24');
});

const jsCalc = (src: string) => `<calculate><script contentType="application/x-javascript">${src}</script></calculate>`;

test('a calculation that runs itself again (execCalculate) is not run a second time inside itself', () => {
  const f = form(num('Self').replace('</field>', `${jsCalc('this.execCalculate(); 5')}</field>`));
  const r = runXfaScripts(f);
  assert.equal(f.root.children[0]!.value, 5);
  assert.ok(r.notes.some((n) => n.node === 'Self' && /started itself again/.test(n.text)), JSON.stringify(r.notes));
  assert.ok(!r.notes.some((n) => /call stack/i.test(n.text)), JSON.stringify(r.notes));
});

test('scripts started by another script (FormCalc and JavaScript) share its steps', () => {
  // B's FormCalc loop is about 12,000 steps; A starts it 100 times (1.2 million), far past one script's 200,000.
  const b = num('B').replace('</field>', '<calculate><script>var n = 0 while (n &lt; 2000) do n = n + 1 endwhile n</script></calculate></field>');
  const a = num('A').replace('</field>', `${jsCalc('for (var i = 0; i &lt; 100; i++) B.execCalculate(); 1')}</field>`);
  const r = runXfaScripts(form(`${b}${a}`));
  assert.ok(r.notes.some((n) => /ran too long/.test(n.text)), JSON.stringify(r.notes));
});

test('a form cannot make more than MAX_FORM_NODES nodes, whatever its occur asks for', () => {
  const rows = `<subform name="Row" layout="row"><occur min="0" max="-1" initial="200000"/>${text('Item')}</subform>`;
  const f = form(`<subform name="Items" layout="tb">${rows}</subform>`);
  // Each row is two nodes (the row and its field); together with the form's own nodes, no more than the cap.
  assert.ok([...f.walk()].length <= MAX_FORM_NODES);
  assert.ok(f.root.children[0]!.children.length > 1000);
});

test('character references past the last character read as the replacement character', () => {
  assert.equal(parseXml('<a>x&#x110000;y&#65;</a>').children[0]!.text, 'x�yA');
});

test('a script object whose name is not a plain name is left out, and the script still runs', () => {
  const vars = `<variables><script name="bad(" contentType="application/x-javascript">var k = 1;</script></variables>`;
  const f = form(`${vars}${num('Out').replace('</field>', `${jsCalc('2 + 3')}</field>`)}`);
  const r = runXfaScripts(f);
  assert.equal(f.root.children.find((c) => c.name === 'Out')!.value, 5);
  assert.deepEqual(r.notes, []);
});
