import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createHostKey, issueCertificate } from './host/certificate';
import { createCertificateVerifier, isPinnableHost, normalizeHostName, parseHostAddress, pinnedAddressOrigin, PinStore } from './pins';

/** A host's certificate, and its pin worked out from the key itself. */
function host(now = new Date()) {
  const key = createHostKey();
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  return {
    pin: createHash('sha256').update(spki).digest('base64url'),
    data: issueCertificate({ privateKey: key, names: ['office-pc'], addresses: [], now }),
  };
}
const right = host();
const other = host();
const expired = host(new Date('2001-01-01T00:00:00.000Z'));

function decide(pins: Parameters<typeof createCertificateVerifier>[0], hostname: unknown, data: unknown): number[] {
  const answers: number[] = [];
  const request = { hostname, certificate: { data } } as Parameters<ReturnType<typeof createCertificateVerifier>>[0];
  createCertificateVerifier(pins)(request, (result) => answers.push(result));
  return answers;
}

test('a pinned host is accepted with its key only, and every other host is left to Chromium', () => {
  const pins = new PinStore();
  pins.replace([{ hostId: right.pin, hosts: ['Office-PC', '192.168.20.5'] }]);
  assert.deepEqual(decide(pins, 'office-pc', right.data), [0]);
  assert.deepEqual(decide(pins, '192.168.20.5', right.data), [0]);
  assert.deepEqual(decide(pins, 'office-pc', other.data), [-2]);
  assert.deepEqual(decide(pins, '192.168.20.5', other.data), [-2]);
  for (const unpinned of ['example.com', 'office-pc2', 'office-pc.local', '192.168.20.6']) {
    assert.deepEqual(decide(pins, unpinned, right.data), [-3], unpinned);
    assert.deepEqual(decide(pins, unpinned, 'not a certificate'), [-3], unpinned);
  }
  assert.deepEqual(decide(new PinStore(), 'office-pc', right.data), [-3]);
});

test('the pin replaces the dates: an expired certificate with the key is accepted', () => {
  const pins = new PinStore();
  pins.replace([{ hostId: expired.pin, hosts: ['office-pc'] }]);
  assert.deepEqual(decide(pins, 'office-pc', expired.data), [0]);
});

test('letter case and a trailing dot do not get past a pin', () => {
  const pins = new PinStore();
  pins.replace([{ hostId: right.pin, hosts: ['office-pc.local'] }]);
  for (const name of ['OFFICE-PC.LOCAL', 'office-pc.local.', 'Office-Pc.Local..']) {
    assert.deepEqual(decide(pins, name, right.data), [0], name);
    assert.deepEqual(decide(pins, name, other.data), [-2], name);
  }
  assert.equal(normalizeHostName('A.B..'), 'a.b');
});

test('every error refuses a pinned host and leaves others to Chromium, without throwing', () => {
  const pins = new PinStore();
  pins.replace([{ hostId: right.pin, hosts: ['office-pc'] }]);
  for (const data of ['', 'not a certificate', undefined, 42, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n']) {
    assert.deepEqual(decide(pins, 'office-pc', data), [-2], String(data));
    assert.deepEqual(decide(pins, 'example.com', data), [-3], String(data));
  }
  // Not knowing whether a host is pinned refuses.
  assert.deepEqual(decide(pins, undefined, right.data), [-2]);
  const broken = {
    pinsFor: () => {
      throw new Error('broken');
    },
  };
  assert.deepEqual(decide(broken, 'example.com', right.data), [-2]);
  const answers: number[] = [];
  createCertificateVerifier(pins)({ hostname: 'office-pc' } as never, (r) => answers.push(r));
  assert.deepEqual(answers, [-2]);
});

test('a host two servers name accepts either key, and replacing drops old pins', () => {
  const pins = new PinStore();
  pins.replace([
    { hostId: right.pin, hosts: ['office-pc'] },
    { hostId: other.pin, hosts: ['office-pc'] },
  ]);
  assert.deepEqual(decide(pins, 'office-pc', right.data), [0]);
  assert.deepEqual(decide(pins, 'office-pc', other.data), [0]);
  assert.deepEqual(decide(pins, 'office-pc', expired.data), [-2]);
  pins.replace([]);
  assert.equal(pins.pinsFor('office-pc'), null);
});

test('only names of computers on the local network can be pinned', () => {
  const yes = ['office-pc', 'OFFICE_PC', 'office-pc.local', 'a.b.LOCAL', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.0.1', '127.0.0.1'];
  const no = [
    'example.com', 'login.microsoftonline.com', 'office-pc.corp.example.com', 'office-pc.local.example.com', 'localhost', 'a.localhost',
    '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.167.0.1', '100.64.0.1', '169.254.1.1', '127.0.0.2', '0.0.0.0', '192.168.001.005',
    '3232235521', '0x7f000001', '[::1]', '::1', 'office pc', 'office-pc.', 'office-pc/x', 'a@office-pc', '', '-a',
  ];
  for (const h of yes) assert.equal(isPinnableHost(h), true, h);
  for (const h of no) assert.equal(isPinnableHost(h), false, h);
  const pins = new PinStore();
  assert.throws(() => pins.replace([{ hostId: right.pin, hosts: ['example.com'] }]));
  assert.throws(() => pins.replace([{ hostId: 'short', hosts: ['office-pc'] }]));
});

test('parseHostAddress takes host:port with a pinnable host and a port from 1024', () => {
  assert.deepEqual(parseHostAddress('Office-PC:47321'), { host: 'office-pc', port: 47321 });
  assert.deepEqual(parseHostAddress('192.168.20.5:1024'), { host: '192.168.20.5', port: 1024 });
  assert.deepEqual(parseHostAddress('office-pc:65535'), { host: 'office-pc', port: 65535 });
  const bad: unknown[] = [
    'office-pc', ':47321', 'office-pc:', 'office-pc:443', 'office-pc:1023', 'office-pc:65536', 'office-pc:047321', 'office-pc:4e4',
    'office-pc:+2000', 'https://office-pc:47321', 'user@office-pc:47321', 'office-pc:47321/path', 'example.com:47321', null, 47321,
    ['office-pc:47321'],
  ];
  for (const value of bad) assert.equal(parseHostAddress(value), null, JSON.stringify(value));
  assert.equal(pinnedAddressOrigin('office-pc:47321'), 'https://office-pc:47321');
});

test('main.ts turns connection sharing off before the app is ready', () => {
  // The desktop e2e suite tests the effect (host-pins.spec.ts), but CI does not run it.
  const lines = fs.readFileSync(path.join(import.meta.dirname, 'main.ts'), 'utf8').split('\n').map((line) => line.trimEnd());
  const ready = lines.findIndex((line) => line.includes('app.whenReady()'));
  assert.ok(ready > 0);
  for (const name of ['disable-http2', 'disable-quic']) {
    const at = lines.indexOf(`app.commandLine.appendSwitch('${name}');`);
    assert.ok(at > 0 && at < ready, name);
  }
});
