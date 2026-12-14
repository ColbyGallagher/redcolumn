import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FormRuntime, type RuntimeField } from './formRuntime.ts';

const text = (name: string, value = '', scripts: RuntimeField['scripts'] = {}): RuntimeField => ({ name, type: 'text', value, scripts });

test('AFNumber: typing is limited to a number, the commit is checked, and the value is shown formatted', () => {
  const rt = new FormRuntime([text('Fee', '', { keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "$", true);', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' })]);
  assert.equal(rt.keystroke('Fee', '', '1'), true);
  assert.equal(rt.keystroke('Fee', '12', '12.'), true);
  assert.equal(rt.keystroke('Fee', '12', '12x'), false);
  assert.equal(rt.keystroke('Fee', '1', '1,'), false);
  assert.deepEqual(rt.commit('Fee', '1234.5'), { ok: true, value: '1234.5', message: null });
  assert.deepEqual(rt.commit('Fee', '-'), { ok: false, value: '-', message: 'The value entered does not match the format of the field [ Fee ]' });
  rt.set('Fee', '1234.5');
  assert.deepEqual(rt.format('Fee'), { text: '$1,234.50', color: null });
});

test('AFNumber_Format with red negatives asks for red text', () => {
  const rt = new FormRuntime([text('Balance', '-20', { format: 'AFNumber_Format(2, 0, 3, 0, "", true);' })]);
  // negStyle 3: parentheses, red.
  assert.deepEqual(rt.format('Balance'), { text: '(20.00)', color: '#ff0000' });
});

test('AFNumber_Format shows a value that is not a number as blank, as Acrobat and pdf.js do', () => {
  // Acrobat's AForm.js and pdf.js's aform.js: AFMakeNumber gives null, so event.value = "".
  const rt = new FormRuntime([text('Fee', 'n/a', { format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' })]);
  assert.deepEqual(rt.format('Fee'), { text: '', color: null });
});

test('a decimal-comma number field stores the value with a point', () => {
  const rt = new FormRuntime([text('Rate', '', { keystroke: 'AFNumber_Keystroke(2, 2, 0, 0, "", true);', format: 'AFNumber_Format(2, 2, 0, 0, " €", false);' })]);
  const r = rt.commit('Rate', '1234,5');
  assert.deepEqual(r, { ok: true, value: '1234.5', message: null });
  rt.set('Rate', r.value);
  assert.equal(rt.format('Rate').text, '1.234,50 €');
});

test('AFDate, AFTime and AFSpecial on a permit form', () => {
  const rt = new FormRuntime([
    text('Start', '', { keystroke: 'AFDate_KeystrokeEx("mm/dd/yyyy");', format: 'AFDate_FormatEx("mm/dd/yyyy");' }),
    text('Time', '', { keystroke: 'AFTime_Keystroke(1);', format: 'AFTime_Format(1);' }),
    text('Zip', '', { keystroke: 'AFSpecial_Keystroke(0);', format: 'AFSpecial_Format(0);' }),
    text('Phone', '', { keystroke: 'AFSpecial_Keystroke(2);', format: 'AFSpecial_Format(2);' }),
    text('SSN', '', { keystroke: 'AFSpecial_Keystroke(3);', format: 'AFSpecial_Format(3);' }),
    text('Permit', '', { keystroke: 'AFSpecial_KeystrokeEx("AA-9999");' }),
  ]);
  assert.equal(rt.commit('Start', '2/30/2026').message, 'Invalid date/time: please ensure that the date/time exists. Field [ Start ] should match format mm/dd/yyyy');
  rt.set('Start', '3/4/26');
  assert.equal(rt.format('Start').text, '03/04/2026');
  // AFTime_Format(1) is "h:MM tt".
  rt.set('Time', '15:30');
  assert.equal(rt.format('Time').text, '3:30 pm');
  assert.equal(rt.keystroke('Zip', '1234', '12345'), true);
  assert.equal(rt.keystroke('Zip', '12345', '123456'), false);
  assert.equal(rt.commit('Zip', '1234').ok, false);
  rt.set('Phone', '5551234567');
  assert.equal(rt.format('Phone').text, '(555) 123-4567');
  rt.set('SSN', '123456789');
  assert.equal(rt.format('SSN').text, '123-45-6789');
  assert.equal(rt.keystroke('Permit', 'A', 'A1'), false);
  assert.equal(rt.commit('Permit', 'AB-12').ok, false);
  assert.equal(rt.commit('Permit', 'AB-1234').ok, true);
});

test('AFRange_Validate refuses a value out of range with Acrobat\'s message', () => {
  const rt = new FormRuntime([text('Storeys', '', { validate: 'AFRange_Validate(true, 1, true, 4);' })]);
  assert.deepEqual(rt.commit('Storeys', '3'), { ok: true, value: '3', message: null });
  assert.deepEqual(rt.commit('Storeys', '5'), { ok: false, value: '5', message: 'Invalid value: must be greater than or equal to 1 and less than or equal to 4.' });
});

test('custom calculate scripts: getField values are numbers, event.value is the result', () => {
  const rt = new FormRuntime([
    text('Qty', '3'),
    text('Price', '12.5'),
    text('Line', '', { calculate: 'var q = this.getField("Qty").value;\nvar p = this.getField("Price").value;\nevent.value = q * p;' }),
    // Bare getField works too; util.printf rounds.
    text('Third', '', { calculate: 'event.value = util.printf("%.2f", getField("Line").value / 3);' }),
    text('Blank', '', { calculate: 'var t = this.getField("Line").value; event.value = t > 0 ? "" : "none";' }),
  ]);
  const changed = rt.recalculate();
  // 3 × 12.5 = 37.5; 37.5 / 3 = 12.5 → "12.50".
  assert.deepEqual([...changed], [
    ['Line', '37.5'],
    ['Third', '12.50'],
  ]);
});

test('calculation order (/CO) is followed, and totals of totals settle', () => {
  const sub = (n: number) => text(`Sub${n}`, '', { calculate: `AFSimple_Calculate("PRD", new Array("Q${n}", "P${n}"));` });
  const fields = [text('Q1', '2'), text('P1', '1.5'), text('Q2', '3'), text('P2', '10'), sub(1), sub(2), text('Total', '', { calculate: 'AFSimple_Calculate("SUM", "Sub1, Sub2");' })];
  // Total first in the order: a second pass picks up the subtotals. 2 × 1.5 + 3 × 10 = 33.
  const rt = new FormRuntime(fields, ['Total', 'Sub1', 'Sub2']);
  rt.recalculate();
  assert.equal(rt.values.get('Total'), '33');
  // Each script adds its name to Log: the order is C, A, B. A second pass finds nothing changed and stops.
  const ordered = new FormRuntime(
    [text('Log'), ...['A', 'B', 'C'].map((n) => text(n, '', { calculate: `getField("Log").value = getField("Log").valueAsString + "${n}"; event.value = "${n}";` }))],
    ['C', 'A', 'B'],
  );
  ordered.recalculate();
  assert.equal(ordered.values.get('Log'), 'CABCAB');
});

test('AFSimple_Calculate over a parent name sums its kids', () => {
  const rt = new FormRuntime([text('Amt.0', '10'), text('Amt.1', '5'), text('Amt.2', ''), text('Sum', '', { calculate: 'AFSimple_Calculate("SUM", new Array("Amt"));' })]);
  rt.recalculate();
  assert.equal(rt.values.get('Sum'), '15');
});

test('custom format and validate scripts, with app.alert as the message', () => {
  const rt = new FormRuntime([
    text('Area', '0', { format: 'if (event.value == 0) event.value = ""; else event.value = event.value + " sq ft";', validate: 'if (event.value > 10000) { app.alert("Areas over 10,000 sq ft need a separate permit."); event.rc = false; }' }),
  ]);
  assert.equal(rt.format('Area').text, '');
  rt.set('Area', '250');
  assert.equal(rt.format('Area').text, '250 sq ft');
  assert.deepEqual(rt.commit('Area', '12000'), { ok: false, value: '12000', message: 'Areas over 10,000 sq ft need a separate permit.' });
  // app.alert({ cMsg: ... }) too.
  const rt2 = new FormRuntime([text('X', '', { validate: 'app.alert({ cMsg: "No", nIcon: 0 }); event.rc = false;' })]);
  assert.equal(rt2.commit('X', '1').message, 'No');
});

test('a custom keystroke script sees the change Acrobat would report', () => {
  const rt = new FormRuntime([text('Digits', '', { keystroke: 'if (!event.willCommit) event.rc = /^[0-9]*$/.test(event.change);' })]);
  assert.equal(rt.keystroke('Digits', '12', '123'), true);
  assert.equal(rt.keystroke('Digits', '12', '12a'), false);
  // Deleting is a change of "".
  assert.equal(rt.keystroke('Digits', '123', '13'), true);
  // Pasting over the middle: the pasted text is the change.
  assert.equal(rt.keystroke('Digits', '1234', '1x4'), false);
});

test('calls outside the supported API are not run, and are reported', () => {
  const rt = new FormRuntime([
    text('Total', '1', { calculate: 'app.launchURL("https://example.com"); this.mailDoc(); this.getField("Total").display = display.hidden; event.value = 2;' }),
    text('Bad', '', { format: 'event.value = ;' }),
  ]);
  rt.recalculate();
  // The rest of the script still ran.
  assert.equal(rt.values.get('Total'), '2');
  assert.deepEqual(
    rt.notes.map((n) => `${n.field} ${n.event}: ${n.text}`),
    ['Total calculate: not run: app.launchURL()', 'Total calculate: not run: this.mailDoc()', 'Total calculate: not run: Field.display ='],
  );
  rt.format('Bad');
  assert.match(rt.notes.at(-1)!.text, /^not run: Unexpected/);
});

test('check() runs every script once without changing values', () => {
  const rt = new FormRuntime([text('A', '5'), text('B', '', { calculate: 'event.value = getField("A").value * 2; app.execMenuItem("Print");' })]);
  const notes = rt.check();
  assert.equal(rt.values.get('B'), '');
  assert.deepEqual(notes.map((n) => n.text), ['not run: app.execMenuItem()']);
});

test('a script that loops for ever is stopped and the field keeps its value', () => {
  const rt = new FormRuntime([text('Loop', '7', { calculate: 'while (true) { event.value = 1; }' })]);
  rt.recalculate();
  assert.equal(rt.values.get('Loop'), '7');
  assert.match(rt.notes[0]!.text, /ran too long/);
});

test('calculations that never settle share one pass of steps, rather than each field getting its own every pass', () => {
  // Each calculation counts up (so values never settle) after a loop of 15,000 turns (about 100,000
  // steps, half of one script's allowance). Three fields would otherwise run 3 x 4 passes = 12 times.
  const counter = 'var i = 0; while (i < 15000) i++; event.value = Number(event.value) + 1;';
  const rt = new FormRuntime(['A', 'B', 'C'].map((n) => text(n, '0', { calculate: counter })));
  rt.recalculate();
  const runs = ['A', 'B', 'C'].map((n) => Number(rt.values.get(n)));
  // The first pass completes for every field; the shared budget (3 x 200,000) stops it well before 12 runs.
  assert.ok(runs.every((r) => r >= 1), String(runs));
  assert.ok(runs.reduce((a, b) => a + b) < 12, String(runs));
  assert.ok(rt.notes.some((n) => /ran too long/.test(n.text)));
});

test('a script cannot build a regular expression that repeats a repeat', () => {
  const rt = new FormRuntime([text('X', '', { calculate: 'event.value = new RegExp("(a+)+$").test("aaaa!") ? "ran" : "no";' })]);
  rt.recalculate();
  assert.equal(rt.values.get('X'), '');
  assert.match(rt.notes[0]!.text, /repeats a repeat/);
});
