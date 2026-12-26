import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { HOSTING_IN_BUILD, hostOffer, type OfferInput } from './offer';

const everything = { RECOLUMN_HOSTING: '1', RECOLUMN_HOST_DIR: 'bundle', RECOLUMN_HOST_DATA: 'data', RECOLUMN_HOST_PG_BIN: 'pg', RECOLUMN_HOST_NODE: 'node.exe', LOCALAPPDATA: 'local' };
const base: OfferInput = { platform: 'win32', arch: 'x64', packaged: true, env: everything, resourcesPath: 'res', appDir: 'dist', exists: () => true };

test('hosting is off in this build', () => {
  assert.equal(HOSTING_IN_BUILD, false);
  assert.equal(hostOffer(base), null);
});

test('an installed build with the flag uses its own files and nothing from the environment', () => {
  assert.deepEqual(hostOffer({ ...base, inBuild: true }), {
    hostDir: path.join('res', 'host'),
    nodePath: path.join('res', 'assistant', 'node.exe'),
    localAppData: 'local',
    pgBinDir: null,
  });
  assert.equal(hostOffer({ ...base, inBuild: true, env: {} }), null);
});

test('only Windows on x64 can host, and only with the server bundle there', () => {
  assert.equal(hostOffer({ ...base, inBuild: true, platform: 'darwin' }), null);
  assert.equal(hostOffer({ ...base, inBuild: true, platform: 'linux' }), null);
  assert.equal(hostOffer({ ...base, inBuild: true, arch: 'arm64' }), null);
  assert.equal(hostOffer({ ...base, inBuild: true, exists: (file) => !file.endsWith('hosted.mjs') }), null);
  assert.equal(hostOffer({ ...base, inBuild: true, exists: (file) => !file.endsWith('node.exe') }), null);
});

test('a development run is switched on by the environment and must name its data folder', () => {
  const dev = { ...base, packaged: false };
  assert.deepEqual(hostOffer(dev), { hostDir: 'bundle', nodePath: 'node.exe', localAppData: 'data', pgBinDir: 'pg' });
  for (const missing of ['RECOLUMN_HOSTING', 'RECOLUMN_HOST_DIR', 'RECOLUMN_HOST_DATA']) {
    assert.equal(hostOffer({ ...dev, env: { ...everything, [missing]: '' } }), null, missing);
  }
  assert.equal(hostOffer({ ...dev, env: { ...everything, RECOLUMN_HOST_NODE: '' } })?.nodePath, path.join('dist', 'assistant', 'node.exe'));
});
