import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopHostNetwork } from '../desktop/host.ts';
import { answerText, askingText, doneText, networkSituation, othersText, situationText, type NetworkSituation } from './networkText.ts';

const LOCAL: DesktopHostNetwork = { listening: false, chosen: false, deviceSeen: false, rule: 'none', blocked: false, publicNetwork: false, policy: false };

test('how things stand on the network', () => {
  const cases: [Partial<DesktopHostNetwork>, NetworkSituation][] = [
    [{}, 'local'],
    [{ rule: 'ok' }, 'ready'],
    [{ rule: 'ok', blocked: true }, 'local'],
    [{ publicNetwork: true }, 'public'],
    [{ publicNetwork: true, listening: true, rule: 'ok' }, 'public_open'],
    [{ policy: true }, 'policy'],
    [{ listening: true, rule: 'ok' }, 'open'],
    [{ listening: true, rule: 'unknown' }, 'open'],
    [{ listening: true, rule: 'stale' }, 'rule_lost'],
    [{ listening: true, rule: 'ok', blocked: true }, 'rule_lost'],
    [{ chosen: true, rule: 'ok' }, 'restart'],
    [{ chosen: true, rule: 'stale' }, 'rule_changed'],
    [{ chosen: true, rule: 'ok', blocked: true }, 'rule_changed'],
  ];
  for (const [change, expected] of cases) assert.equal(networkSituation({ ...LOCAL, ...change }), expected, JSON.stringify(change));
});

test('every answer that is not already said by how things stand has its own words', () => {
  const said = (['refused', 'needs_admin', 'elevation_blocked', 'timeout', 'failed'] as const).map((answer) => answerText(answer));
  assert.ok(said.every(Boolean));
  assert.equal(new Set(said).size, said.length);
  for (const answer of ['allowed', 'public_network', 'policy'] as const) assert.equal(answerText(answer), null);
});

test('the status line, where nobody is connected', () => {
  assert.equal(othersText({ others: 'local' }), 'Hosting. Only this computer can use it.');
  assert.equal(othersText({ reachable: false }), 'Hosting. Only this computer can use it.');
  assert.equal(othersText({ others: 'shut' }), 'Hosting. Windows may be keeping others out.');
  assert.equal(othersText({ others: 'waiting' }), 'Hosting. Waiting for the first person to connect.');
  assert.equal(othersText({ others: 'nobody' }), 'Hosting. Nobody else is connected yet.');
  assert.equal(othersText({}), 'Hosting. Nobody else is connected yet.');
});

test('nothing on screen claims that others can reach this computer', () => {
  const all = (['open', 'ready', 'public', 'public_open', 'policy', 'rule_lost', 'rule_changed', 'restart', 'local'] as const).map(situationText);
  for (const text of all) assert.doesNotMatch(text, /reachable/i);
});

test('the last screen of setup does not say it is open while Windows may be keeping others out', () => {
  assert.equal(doneText({ reachable: true }), 'It is open to your network. Waiting for the first person to connect.');
  assert.equal(doneText({ reachable: true, shut: true }), 'Windows may be keeping others out. To see why, choose File › Host on This Computer.');
  for (const shut of [false, true]) assert.match(doneText({ reachable: false, shut }), /^Only this computer can use it for now\./);
});

test('says what is being waited for', () => {
  assert.equal(askingText(false), 'Waiting for Windows…');
  assert.equal(askingText(true), 'Stopping others from connecting…');
});
