import assert from 'node:assert/strict';
import { test } from 'node:test';
import { givesNoAddress, inviteLink, type HostedInvites } from './inviteLink.ts';

const ID = 'h'.repeat(43);
const TOKEN = 't'.repeat(43);
const PATH = `/#/invite/${TOKEN}`;
const block = (addresses: string[]) => ({ id: ID, name: 'Studio PC', addresses });
const answers = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
const hosted = (over: Partial<HostedInvites>): HostedInvites => ({
  storageKey: `host:${ID}`,
  configured: undefined,
  fetch: answers({ host: block(['studio-pc:8443']) }),
  ...over,
});
const join = (addresses: string) => `redcolumn://join/?v=1&k=${ID}&a=${addresses}&t=${TOKEN}`;

test('an ordinary server has a web link', async () => {
  assert.equal(await inviteLink(PATH, 'https://reviews.example.test', null), `https://reviews.example.test/#/invite/${TOKEN}`);
});

test('a hosted server has a join link with the addresses it gives now', async () => {
  const link = await inviteLink(PATH, 'https://192.168.1.20:8443', hosted({ configured: block(['192.168.1.9:8443']) }));
  assert.equal(link, join('studio-pc:8443'));
});

test('when it does not answer, the addresses from connecting are used', async () => {
  const fail = async () => {
    throw new TypeError('offline');
  };
  const link = await inviteLink(PATH, 'https://x', hosted({ fetch: fail, configured: block(['192.168.1.9:8443']) }));
  assert.equal(link, join('192.168.1.9:8443'));
});

test('no link rather than one that cannot work or names another computer', async () => {
  const other = { ...block(['studio-pc:8443']), id: 'o'.repeat(43) };
  const cases: Partial<HostedInvites>[] = [
    { fetch: answers({}) },
    { fetch: answers({ host: other }) },
    { fetch: answers({}), configured: other },
    { fetch: answers({ host: block([]) }) },
    { fetch: answers({ host: block(['127.0.0.1:8443', 'evil.example.com:8443']) }) },
  ];
  for (const over of cases) assert.equal(await inviteLink(PATH, 'https://x', hosted(over)), null);
  assert.equal(await inviteLink('/#/elsewhere', 'https://x', hosted({})), null);
});

test('a server that answers with no address another computer could use is known before any invite is made', async () => {
  assert.equal(await givesNoAddress(hosted({ fetch: answers({ mode: 'server' }) })), true);
  assert.equal(await givesNoAddress(hosted({ fetch: answers({ host: block(['127.0.0.1:8443']) }) })), true);
  assert.equal(await givesNoAddress(hosted({})), false);
  // No answer says nothing either way.
  assert.equal(await givesNoAddress(hosted({ fetch: answers({}, 503) })), false);
  const fail = async () => {
    throw new TypeError('offline');
  };
  assert.equal(await givesNoAddress(hosted({ fetch: fail })), false);
});
