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

test('only a development run can be told to listen on the network or to give out another address', () => {
  const env = { ...everything, RECOLUMN_HOST_LISTEN: '1', RECOLUMN_HOST_ADDRESS: 'studio-pc' };
  const dev = hostOffer({ ...base, packaged: false, env });
  assert.equal(dev?.listen, true);
  assert.equal(dev?.testAddress, 'studio-pc');
  const installed = hostOffer({ ...base, inBuild: true, env });
  assert.equal(installed?.listen, undefined);
  assert.equal(installed?.testAddress, undefined);
  assert.equal(hostOffer({ ...base, env }), null);
  // Nothing an invite link could not hold.
  assert.equal(hostOffer({ ...base, packaged: false, env: { ...env, RECOLUMN_HOST_ADDRESS: 'redcolumn.example' } })?.testAddress, undefined);
});

test('only a development run can be told which port the server takes', () => {
  const env = { ...everything, RECOLUMN_HOST_PORT: '50123' };
  assert.equal(hostOffer({ ...base, packaged: false, env })?.serverPort, 50123);
  assert.equal(hostOffer({ ...base, inBuild: true, env })?.serverPort, undefined);
  // Not a port, or one that needs an administrator.
  for (const bad of ['', 'x', '80', '50123.5', '70000']) {
    assert.equal(hostOffer({ ...base, packaged: false, env: { ...env, RECOLUMN_HOST_PORT: bad } })?.serverPort, undefined, bad);
  }
});
