import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobSettings, parseDefaultPrinter, printOptions } from './printOptions.ts';

const good = { deviceName: 'Office', copies: 2, width: 842, height: 595, greyscale: true };

test('only a listed printer, whole copies and a real paper size are accepted', () => {
  assert.deepEqual(jobSettings(good, ['Office']), good);
  assert.throws(() => jobSettings(good, ['Other']), /printer/);
  assert.throws(() => jobSettings({ ...good, copies: 0 }, ['Office']), /copies/);
  assert.throws(() => jobSettings({ ...good, copies: 1.5 }, ['Office']), /copies/);
  assert.throws(() => jobSettings({ ...good, width: Infinity }, ['Office']), /paper/);
  assert.throws(() => jobSettings(null, ['Office']), /printer/);
});

test('landscape A4 is asked for as upright A4 turned, in microns', () => {
  const options = printOptions(good);
  assert.equal(options.landscape, true);
  // 595 pt and 842 pt at 25400/72 microns a point.
  assert.deepEqual(options.pageSize, { width: 209903, height: 297039 });
  assert.equal(options.color, false);
  assert.equal(options.silent, true);
});

test('the default printer is read from the system', () => {
  assert.equal(parseDefaultPrinter('win32', '\r\nHKEY_CURRENT_USER\\x\r\n    Device    REG_SZ    Office Laser,winspool,Ne00:\r\n'), 'Office Laser');
  assert.equal(parseDefaultPrinter('linux', 'system default destination: Office_Laser\n'), 'Office_Laser');
  assert.equal(parseDefaultPrinter('darwin', 'no system default destination\n'), null);
});
