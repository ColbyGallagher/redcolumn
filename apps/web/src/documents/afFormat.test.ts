import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateFormat, dateProblem, formatDigits, makeNumber, maskKeystroke, numberFormat, numberKeystroke, parseDateEx, percentFormat, printd, printf, printx, rangeProblem, roundTo, specialFormat, specialKeystroke } from './afFormat.ts';

test('makeNumber reads field values, typed numbers and decimal commas', () => {
  assert.equal(makeNumber('1234.5'), 1234.5);
  assert.equal(makeNumber(' -3 '), -3);
  assert.equal(makeNumber('.5'), 0.5);
  assert.equal(makeNumber('1,234.50'), 1234.5);
  assert.equal(makeNumber('$12'), 12);
  assert.equal(makeNumber('(3)'), -3);
  assert.equal(makeNumber('45%'), 0.45);
  // One comma, not three digits after it: a decimal comma.
  assert.equal(makeNumber('12,5'), 12.5);
  assert.equal(makeNumber('1,234'), 1234);
  assert.equal(makeNumber(7), 7);
  assert.equal(makeNumber(''), null);
  assert.equal(makeNumber('abc'), null);
  assert.equal(makeNumber('1.2.3'), null);
});

test('roundTo rounds halves away from zero', () => {
  // 1.005 is stored a little under 1.005, so toFixed(2) gives 1.00; people expect 1.01.
  assert.equal(roundTo(1.005, 2), 1.01);
  assert.equal(roundTo(-2.5, 0), -3);
  assert.equal(roundTo(2.345, 1), 2.3);
});

test('formatDigits: the five separator styles', () => {
  assert.equal(formatDigits(1234567.891, 2, 0), '1,234,567.89');
  assert.equal(formatDigits(1234567.891, 2, 1), '1234567.89');
  assert.equal(formatDigits(1234567.891, 2, 2), '1.234.567,89');
  assert.equal(formatDigits(1234567.891, 2, 3), '1234567,89');
  assert.equal(formatDigits(1234567.891, 2, 4), "1'234'567.89");
  assert.equal(formatDigits(999.5, 0, 0), '1,000');
});

test('AFNumber_Format: decimals, separators, the four negative styles and currency', () => {
  assert.deepEqual(numberFormat('1234.5', 2, 0, 0, '$', true), { text: '$1,234.50', red: false });
  assert.deepEqual(numberFormat('1234.5', 2, 2, 0, ' €', false), { text: '1.234,50 €', red: false });
  assert.deepEqual(numberFormat('-1234.5', 2, 0, 0, '', true), { text: '-1,234.50', red: false });
  assert.deepEqual(numberFormat('-1234.5', 2, 0, 1, '', true), { text: '1,234.50', red: true });
  assert.deepEqual(numberFormat('-1234.5', 2, 0, 2, '$', true), { text: '($1,234.50)', red: false });
  assert.deepEqual(numberFormat('-1234.5', 2, 0, 3, '', true), { text: '(1,234.50)', red: true });
  // -0.001 rounds to 0.00: no minus.
  assert.deepEqual(numberFormat('-0.001', 2, 0, 0, '', true), { text: '0.00', red: false });
  assert.deepEqual(numberFormat('', 2, 0, 0, '$', true), { text: '', red: false });
  assert.deepEqual(numberFormat('n/a', 2, 0, 0, '$', true), { text: 'n/a', red: false });
});

test('AFPercent_Format: × 100 with a percent sign', () => {
  assert.equal(percentFormat('0.125', 1, 0), '12.5%');
  assert.equal(percentFormat('12.3456', 2, 0), '1,234.56%');
  assert.equal(percentFormat('0.5', 0, 0, true), '%50');
  assert.equal(percentFormat('-0.25', 0, 0), '-25%');
});

test('AFNumber_Keystroke: digits, a sign and one decimal mark of the style', () => {
  // Point styles while typing.
  assert.equal(numberKeystroke('12', 0, false).ok, true);
  assert.equal(numberKeystroke('-', 0, false).ok, true);
  assert.equal(numberKeystroke('12.', 0, false).ok, true);
  assert.equal(numberKeystroke('12.3.', 0, false).ok, false);
  assert.equal(numberKeystroke('12a', 0, false).ok, false);
  assert.equal(numberKeystroke('1,000', 0, false).ok, false);
  // On commit a lone sign is not a number.
  assert.equal(numberKeystroke('-', 0, true).ok, false);
  assert.deepEqual(numberKeystroke('12.50', 0, true), { ok: true, value: '12.50' });
  // Comma styles: a decimal comma, kept as a point.
  assert.equal(numberKeystroke('12.5', 2, false).ok, false);
  assert.deepEqual(numberKeystroke('12,5', 2, true), { ok: true, value: '12.5' });
  assert.equal(numberKeystroke('', 0, true).ok, true);
});

test('util.printd: date and time tokens', () => {
  const d = new Date(2026, 2, 4, 15, 7, 9); // Wednesday 4 March 2026, 3:07:09 pm
  assert.equal(printd('mm/dd/yyyy', d), '03/04/2026');
  assert.equal(printd('m/d/yy', d), '3/4/26');
  assert.equal(printd('dddd, mmmm d, yyyy', d), 'Wednesday, March 4, 2026');
  assert.equal(printd('ddd d-mmm-yy', d), 'Wed 4-Mar-26');
  assert.equal(printd('HH:MM:ss', d), '15:07:09');
  assert.equal(printd('h:MM tt', d), '3:07 pm');
  assert.equal(printd('hh:MM t', d), '03:07 p');
  // A backslash quotes: \m is a letter m, not the month.
  assert.equal(printd('d\\m', d), '4m');
  assert.equal(printd(0, d), 'D:20260304150709');
  assert.equal(printd(1, d), '2026.03.04 15:07:09');
});

test('AFParseDateEx reads dates in the format order, with month names, run-together digits and ISO', () => {
  const ymd = (d: Date | null) => (d ? [d.getFullYear(), d.getMonth() + 1, d.getDate()] : null);
  assert.deepEqual(ymd(parseDateEx('3/4/2026', 'mm/dd/yyyy')), [2026, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('3/4/2026', 'dd/mm/yyyy')), [2026, 4, 3]);
  assert.deepEqual(ymd(parseDateEx('03-04-26', 'mm/dd/yy')), [2026, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('3/4/75', 'mm/dd/yy')), [1975, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('March 4, 2026', 'mm/dd/yyyy')), [2026, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('4 Mar 2026', 'd-mmm-yyyy')), [2026, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('03042026', 'mmddyyyy')), [2026, 3, 4]);
  assert.deepEqual(ymd(parseDateEx('2026-03-04', 'dd/mm/yyyy')), [2026, 3, 4]);
  // A missing year is this year.
  assert.deepEqual(ymd(parseDateEx('3/4', 'mm/dd/yyyy', new Date(2030, 0, 1))), [2030, 3, 4]);
  // Not a real day, or not a date.
  assert.equal(parseDateEx('2/30/2026', 'mm/dd/yyyy'), null);
  assert.equal(parseDateEx('13/1/2026', 'mm/dd/yyyy'), null);
  assert.equal(parseDateEx('soon', 'mm/dd/yyyy'), null);
  assert.equal(parseDateEx('1/2/3/4', 'mm/dd/yyyy'), null);
});

test('AFParseDateEx reads times, with am and pm', () => {
  const hm = (d: Date | null) => (d ? [d.getHours(), d.getMinutes()] : null);
  assert.deepEqual(hm(parseDateEx('3:07 pm', 'h:MM tt')), [15, 7]);
  assert.deepEqual(hm(parseDateEx('12:30 am', 'h:MM tt')), [0, 30]);
  assert.deepEqual(hm(parseDateEx('12:30 pm', 'h:MM tt')), [12, 30]);
  assert.deepEqual(hm(parseDateEx('23:59', 'HH:MM')), [23, 59]);
  assert.equal(parseDateEx('24:10', 'HH:MM'), null);
  assert.equal(parseDateEx('13:00 pm', 'h:MM tt'), null);
});

test('AFDate_FormatEx / AFTime_Format show the value in the format; non-dates stay as typed', () => {
  assert.equal(dateFormat('2026-09-29', 'dd/mm/yyyy'), '29/09/2026');
  assert.equal(dateFormat('9/29/26', 'mmm d, yyyy'), 'Sep 29, 2026');
  assert.equal(dateFormat('15:07', 'h:MM tt'), '3:07 pm');
  // AFDate_Format(2) is "mm/dd/yy".
  assert.equal(dateFormat('9/29/2026', 2), '09/29/26');
  assert.equal(dateFormat('not a date', 'dd/mm/yyyy'), 'not a date');
  assert.equal(dateFormat('', 'dd/mm/yyyy'), '');
});

test('AFDate_KeystrokeEx on commit names the field and the format', () => {
  assert.equal(dateProblem('2/29/2027', 'mm/dd/yyyy', 'Start'), 'Invalid date/time: please ensure that the date/time exists. Field [ Start ] should match format mm/dd/yyyy');
  assert.equal(dateProblem('2/28/2027', 'mm/dd/yyyy', 'Start'), null);
  assert.equal(dateProblem('', 'mm/dd/yyyy', 'Start'), null);
});

test('AFSpecial_Format: zip, zip + 4, phone and social security number', () => {
  assert.equal(specialFormat('12345', 0), '12345');
  assert.equal(specialFormat('123456789', 1), '12345-6789');
  assert.equal(specialFormat('5551234567', 2), '(555) 123-4567');
  assert.equal(specialFormat('5551234', 2), '555-1234');
  assert.equal(specialFormat('123456789', 3), '123-45-6789');
  // Already laid out: the same.
  assert.equal(specialFormat('123-45-6789', 3), '123-45-6789');
});

test('AFSpecial_Keystroke: digits up to the length while typing, exactly the length on commit', () => {
  assert.equal(specialKeystroke('1234', 0, false), true);
  assert.equal(specialKeystroke('123456', 0, false), false);
  assert.equal(specialKeystroke('1234', 0, true), false);
  assert.equal(specialKeystroke('12345', 0, true), true);
  assert.equal(specialKeystroke('12a', 0, false), false);
  assert.equal(specialKeystroke('(555) 123-4567', 2, true), true);
  assert.equal(specialKeystroke('555-1234', 2, true), true);
  assert.equal(specialKeystroke('55512345', 2, true), false);
  assert.equal(specialKeystroke('123-45-678', 3, true), false);
  assert.equal(specialKeystroke('123-45-6789', 3, true), true);
});

test('AFSpecial_KeystrokeEx: an arbitrary mask', () => {
  // A permit number: two letters, a dash, four digits.
  assert.equal(maskKeystroke('AB', 'AA-9999', false), true);
  assert.equal(maskKeystroke('A1', 'AA-9999', false), false);
  assert.equal(maskKeystroke('AB-12', 'AA-9999', false), true);
  assert.equal(maskKeystroke('AB-12', 'AA-9999', true), false);
  assert.equal(maskKeystroke('AB-1234', 'AA-9999', true), true);
  assert.equal(maskKeystroke('AB-12345', 'AA-9999', false), false);
  // * takes the rest.
  assert.equal(maskKeystroke('X-anything at all', 'O-*', true), true);
});

test('util.printx lays characters into a mask', () => {
  assert.equal(printx('(999) 999-9999', '5551234567'), '(555) 123-4567');
  assert.equal(printx('>AAA-999', 'abc123'), 'ABC-123');
  assert.equal(printx('9\\9-999', '1234'), '19-234');
  assert.equal(printx('99-99', '1'), '1');
});

test('AFRange_Validate: Acrobat\'s messages for each kind of range', () => {
  assert.equal(rangeProblem('5', true, 0, true, 10), null);
  assert.equal(rangeProblem('11', true, 0, true, 10), 'Invalid value: must be greater than or equal to 0 and less than or equal to 10.');
  assert.equal(rangeProblem('-1', true, 0, false, 0), 'Invalid value: must be greater than or equal to 0.');
  assert.equal(rangeProblem('101', false, 0, true, 100), 'Invalid value: must be less than or equal to 100.');
  assert.equal(rangeProblem('', true, 0, true, 10), null);
});

test('util.printf: %d, %f, %s, %x, flags, widths and Acrobat\'s separator flag', () => {
  assert.equal(printf('%.2f', [3.14159]), '3.14');
  assert.equal(printf('%,0.2f', [1234567.891]), '1,234,567.89');
  assert.equal(printf('%,2.2f', [1234567.891]), '1.234.567,89');
  assert.equal(printf('%.2f', [1234567.891]), '1234567.89');
  assert.equal(printf('%d items', [42.9]), '42 items');
  assert.equal(printf('%05d', [42]), '00042');
  assert.equal(printf('%+d', [5]), '+5');
  assert.equal(printf('%-5s|', ['ab']), 'ab   |');
  assert.equal(printf('%5s|', ['ab']), '   ab|');
  assert.equal(printf('%x', [255]), 'ff');
  assert.equal(printf('%s of %s, 100%%', [1, 2]), '1 of 2, 100%');
  assert.equal(printf('%.2f', [-0.001]), '0.00');
  assert.equal(printf('%.1f', [-2.25]), '-2.3');
});

test('util.printf refuses text over ten million characters rather than making it', () => {
  // One width of 20 million, and 3 widths of 4 million (12 million together).
  assert.throws(() => printf('%20000000d', [1]), /too long/);
  assert.throws(() => printf('%4000000s%4000000s%4000000s', ['a', 'b', 'c']), /too long/);
  assert.equal(printf('%5s|%-3d|', ['ab', 7]).length, 'ab'.length + 3 + 1 + 3 + 1);
});
