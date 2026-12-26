/** The `disableHosting` switch, from every source to the question the hosting code asks. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  describePolicy,
  failedPolicy,
  isHostingAllowedByPolicy,
  loadPolicy,
  mergePolicy,
  NO_POLICY,
  parsePolicyJson,
  parsePolicyRegistry,
  parsePowerShellRegistry,
  parseRegQuery,
  REGISTRY_KEY,
  SWITCHES,
  type PolicyPart,
  type RegValue,
  type Run,
} from './policy.ts';
import { escapeRegExp, makeTempDir, removeTempDir } from './safe.ts';
import { isServerAllowedByPolicy } from './servers.ts';

const allowed = (...parts: PolicyPart[]) => isHostingAllowedByPolicy(mergePolicy(parts));
const json = (value: unknown) => parsePolicyJson('policy.json', JSON.stringify(value));
const registry = (value: RegValue) => parsePolicyRegistry('reg', { values: new Map([['disablehosting', value]]), list: null });

test('hosting is allowed with no policy, and with a policy that does not mention it', () => {
  assert.equal(isHostingAllowedByPolicy(NO_POLICY), true);
  assert.equal(allowed(), true);
  assert.equal(allowed(json({ disableAssistant: true })), true);
  assert.equal(allowed(json({ disableHost: true })), true); // Unknown keys are ignored.
});

test('policy file: true turns hosting off, false leaves it on, whatever the case of the key', () => {
  for (const key of ['disableHosting', 'DisableHosting', 'DISABLEHOSTING']) {
    assert.equal(allowed(json({ [key]: true })), false, key);
    assert.equal(allowed(json({ [key]: false })), true, key);
  }
});

test('policy file: a value of the wrong type turns hosting off and is logged', () => {
  for (const value of ['true', 'false', '', 0, 1, null, [], [false], {}]) {
    const policy = mergePolicy([json({ disableHosting: value })]);
    assert.equal(isHostingAllowedByPolicy(policy), false, JSON.stringify(value));
    assert.match(policy.problems.join('\n'), /disableHosting must be true or false/);
  }
});

test('registry: only a REG_DWORD of 0 leaves hosting on', () => {
  assert.equal(allowed(registry({ type: 'dword', value: 0 })), true);
  assert.equal(allowed(registry({ type: 'dword', value: 1 })), false);
  const malformed: RegValue[] = [
    { type: 'dword', value: 2 },
    { type: 'dword', value: Number.NaN },
    { type: 'string', value: '0' },
    { type: 'multi', value: [] },
    { type: 'other', kind: 'REG_BINARY' },
  ];
  for (const value of malformed) assert.equal(allowed(registry(value)), false, JSON.stringify(value));
});

test('registry: the value is read from reg.exe and from the PowerShell fallback', () => {
  for (const [data, expected] of [['0x1', false], ['0x0', true]] as const) {
    const values = parseRegQuery(`\r\n${REGISTRY_KEY}\r\n    DisableHosting    REG_DWORD    ${data}\r\n`).get(REGISTRY_KEY.toLowerCase())!;
    assert.equal(allowed(parsePolicyRegistry('reg', { values, list: null })), expected, data);
    const ps = parsePowerShellRegistry(JSON.stringify({ main: { DisableHosting: { kind: 'DWord', value: Number(data) } } }))!;
    assert.equal(allowed(parsePolicyRegistry('reg', ps)), expected, data);
  }
});

test('any source that turns hosting off wins', () => {
  const off = json({ disableHosting: true });
  const on = registry({ type: 'dword', value: 0 });
  assert.equal(allowed(off, on), false);
  assert.equal(allowed(on, off), false);
  assert.equal(allowed(on, json({ disableHosting: false })), true);
});

test('an unusable policy file, or a failure to read the policy, turns hosting off', async () => {
  for (const text of ['{ "disableHosting": false', '[]', 'null', 'false']) {
    assert.equal(allowed(parsePolicyJson('policy.json', text)), false, text);
  }
  assert.equal(isHostingAllowedByPolicy(failedPolicy(new Error('boom'))), false);
  const dir = makeTempDir('redcolumn-policy-');
  try {
    const big = path.join(dir, 'big.json');
    await fs.writeFile(big, `{"disableHosting":false,"comment":"${'x'.repeat(70 * 1024)}"}`);
    for (const file of [dir, big]) assert.equal(isHostingAllowedByPolicy(await loadPolicy({ platform: 'linux', files: [file] })), false, file);
  } finally {
    removeTempDir(dir);
  }
});

test('the machine file is read on every platform, and cannot loosen the registry', async () => {
  const dir = makeTempDir('redcolumn-policy-');
  try {
    const file = path.join(dir, 'policy.json');
    await fs.writeFile(file, '{"disableHosting":true}');
    for (const platform of ['darwin', 'linux'] as const) assert.equal(isHostingAllowedByPolicy(await loadPolicy({ platform, files: [file] })), false, platform);
    await fs.writeFile(file, '{"disableHosting":false}');
    const exec: Run = async (_file, args) => ({
      code: 0,
      stdout: args[1] === REGISTRY_KEY ? `\r\n${REGISTRY_KEY}\r\n    DisableHosting    REG_DWORD    0x1\r\n` : `\r\n${REGISTRY_KEY}\r\n`,
    });
    assert.equal(isHostingAllowedByPolicy(await loadPolicy({ platform: 'win32', files: [file], exec })), false);
  } finally {
    removeTempDir(dir);
  }
});

test('hosting and joining are limited separately', () => {
  // Hosting off: a server someone else hosts may still be joined.
  const noHosting = mergePolicy([json({ disableHosting: true })]);
  assert.equal(isServerAllowedByPolicy('https://office-pc:47321', noHosting), true);
  // Joining closed by allowedServers: that says nothing about hosting.
  const noJoining = mergePolicy([json({ allowedServers: [] })]);
  assert.equal(isServerAllowedByPolicy('https://office-pc:47321', noJoining), false);
  assert.equal(isHostingAllowedByPolicy(noJoining), true);
});

test('the log line names the switch', () => {
  assert.match(describePolicy(mergePolicy([json({ disableHosting: true })])), /disableHosting/);
});

test('the Group Policy template offers every switch, with its text', async () => {
  const admin = path.join(import.meta.dirname, '../../../docs/admin');
  const admx = await fs.readFile(path.join(admin, 'redcolumn.admx'), 'utf8');
  const adml = await fs.readFile(path.join(admin, 'en-US/redcolumn.adml'), 'utf8');
  for (const name of SWITCHES.map((s) => s[0]!.toUpperCase() + s.slice(1))) {
    assert.match(admx, new RegExp(`<policy name="${escapeRegExp(name)}"[^>]* valueName="${escapeRegExp(name)}">`));
    for (const id of [name, `${name}_Help`]) assert.ok(adml.includes(`<string id="${id}">`), id);
  }
});
