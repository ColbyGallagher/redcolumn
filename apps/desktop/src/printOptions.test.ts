import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cupsEnv, jobSettings, lpArgs, macPrinterSettingsUrl, parseDefaultPrinter, parseLpstatPrinters, printOptions, printTicketXml } from './printOptions.ts';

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

test('two-sided printing is passed on only when chosen, and only as a known value', () => {
  assert.deepEqual(jobSettings({ ...good, duplex: 'long-edge' }, ['Office']), { ...good, duplex: 'long-edge' });
  assert.equal('duplex' in jobSettings(good, ['Office']), false);
  assert.throws(() => jobSettings({ ...good, duplex: 'sideways' }, ['Office']), /two-sided/);
  assert.throws(() => jobSettings({ ...good, duplex: true }, ['Office']), /two-sided/);
});

test('lp gets the IPP sides option for two-sided printing', () => {
  const sides = (duplex?: 'one-sided' | 'long-edge' | 'short-edge') => lpArgs({ ...good, greyscale: false, duplex }, '/files/a.pdf').filter((a) => a.startsWith('sides='));
  assert.deepEqual(sides('long-edge'), ['sides=two-sided-long-edge']);
  assert.deepEqual(sides('short-edge'), ['sides=two-sided-short-edge']);
  assert.deepEqual(sides('one-sided'), ['sides=one-sided']);
  assert.deepEqual(sides(undefined), []);
  // Options stay before the separator, the file after it.
  assert.deepEqual(lpArgs({ ...good, greyscale: false, duplex: 'short-edge' }, '/files/a.pdf').slice(-4), ['-o', 'sides=two-sided-short-edge', '--', '/files/a.pdf']);
});

test('Electron and the Windows print ticket get the same two-sided choice', () => {
  assert.equal(printOptions({ ...good, duplex: 'long-edge' }).duplexMode, 'longEdge');
  assert.equal(printOptions({ ...good, duplex: 'one-sided' }).duplexMode, 'simplex');
  assert.equal('duplexMode' in printOptions(good), false);
  assert.match(printTicketXml({ ...good, duplex: 'short-edge' }), /<psf:Feature name="psk:JobDuplexAllDocumentsContiguously"><psf:Option name="psk:TwoSidedShortEdge"\/><\/psf:Feature>/);
  assert.doesNotMatch(printTicketXml(good), /Duplex/);
});

test('lpstat -p lists every queue once, with paused ones marked', () => {
  const out = [
    'printer Office_Laser is idle.  enabled since Tue Apr 14 15:46:51 2026',
    'printer Plotter_A0 now printing Plotter_A0-12.  enabled since Sat Oct 10 17:28:04 2026',
    '\tWaiting for job to complete.',
    'printer Old-Inkjet disabled since Mon Jan  5 09:00:00 2026 -',
    '\tPaused',
    'printer Office_Laser is idle.  enabled since Tue Apr 14 15:46:51 2026',
    '',
  ].join('\n');
  assert.deepEqual(parseLpstatPrinters(out), [
    { name: 'Office_Laser', enabled: true },
    { name: 'Plotter_A0', enabled: true },
    { name: 'Old-Inkjet', enabled: false },
  ]);
  assert.deepEqual(parseLpstatPrinters('lpstat: No destinations added.\n'), []);
  assert.deepEqual(parseLpstatPrinters(''), []);
});

test('lpstat runs in the C locale, so its English output can be read', () => {
  const env = cupsEnv({ PATH: '/usr/bin', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' });
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.LANG, 'C');
  assert.equal(env.PATH, '/usr/bin');
});

test('the Mac printer settings open in System Settings, or System Preferences before macOS 13', () => {
  assert.equal(macPrinterSettingsUrl('25.3.0'), 'x-apple.systempreferences:com.apple.Print-Scan-Settings.extension');
  assert.equal(macPrinterSettingsUrl('22.1.0'), 'x-apple.systempreferences:com.apple.Print-Scan-Settings.extension');
  assert.equal(macPrinterSettingsUrl('21.6.0'), 'x-apple.systempreferences:com.apple.preference.printfax');
});
