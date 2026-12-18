import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jobSettings, lpArgs, parseDefaultPrinter, printOptions, printTicketXml } from './printOptions.ts';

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

test('CUPS lp arguments pass printer, copies, media size, greyscale and separator', () => {
  assert.deepEqual(lpArgs(good, '/files/sheet.pdf'), [
    '-d',
    'Office',
    '-n',
    '2',
    '-o',
    'collate=true',
    '-o',
    'media=A4',
    '-o',
    'ColorModel=Gray',
    '-o',
    'print-color-mode=monochrome',
    '--',
    '/files/sheet.pdf',
  ]);
  assert.deepEqual(lpArgs({ deviceName: 'Plotter', copies: 1, width: 1000, height: 1500, greyscale: false }, '/files/-weird.pdf'), [
    '-d',
    'Plotter',
    '-n',
    '1',
    '-o',
    'collate=true',
    '-o',
    'media=Custom.1000x1500pt',
    '--',
    '/files/-weird.pdf',
  ]);
});

test('Windows PrintTicket XML encodes copies, orientation, colour and standard or custom media', () => {
  const xml = printTicketXml(good);
  assert.match(xml, /JobCopiesAllDocuments[^>]*><psf:Value[^>]*>2<\/psf:Value>/);
  assert.match(xml, /psk:Landscape/);
  assert.match(xml, /psk:Monochrome/);
  assert.match(xml, /psk:ISOA4/);

  const custom = printTicketXml({ deviceName: 'Plotter', copies: 1, width: 1000, height: 1500, greyscale: false });
  assert.match(custom, /psk:Portrait/);
  assert.match(custom, /psk:Color/);
  assert.match(custom, /psk:CustomMediaSize/);
  assert.match(custom, /MediaSizeWidth[^>]*><psf:Value[^>]*>352778<\/psf:Value>/);
  assert.match(custom, /MediaSizeHeight[^>]*><psf:Value[^>]*>529167<\/psf:Value>/);
});
