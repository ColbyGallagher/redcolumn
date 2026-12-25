import assert from 'node:assert/strict';
import test from 'node:test';
import { explainReason, windowsProbe, type Reason } from './backup-reason';

const unreachable: Reason = { code: 'folder_unreachable', at: 'backup' };
const share = String.raw`\\fileserver\backups\redcolumn`;

test('a share that wants a sign-in is named', async () => {
  const says = (number: number | null) => explainReason(unreachable, share, { platform: 'win32', probe: async () => number });
  for (const number of [5, 86, 1219, 1326]) assert.deepEqual(await says(number), { code: 'share_sign_in', at: 'backup' });
  // Not found, and no answer.
  for (const number of [0, 53, 67, null]) assert.deepEqual(await says(number), unreachable);
});

test('only an unclear fault of a share is asked about', async () => {
  const probe = async () => assert.fail('asked');
  const drive = String.raw`E:\backups`;
  assert.equal(await explainReason(unreachable, drive, { platform: 'win32', probe }), unreachable);
  assert.equal(await explainReason(unreachable, String.raw`\\?\E:\backups`, { platform: 'win32', probe }), unreachable);
  const full: Reason = { code: 'disk_full', at: 'backup' };
  assert.equal(await explainReason(full, share, { platform: 'win32', probe }), full);
  const data: Reason = { code: 'io_error', at: 'data' };
  assert.equal(await explainReason(data, share, { platform: 'win32', probe }), data);
});

test('Windows gives its own number for a folder', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  assert.equal(await windowsProbe(process.cwd()), 0);
  // No such share on this computer.
  assert.equal(await windowsProbe(String.raw`\\127.0.0.1\redcolumn-no-such-share`), 67);
});
