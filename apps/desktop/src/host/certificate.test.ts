import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { connect, createServer } from 'node:tls';
import { test } from 'node:test';
import { createHostKey, derInteger, derValue, isHostName, issueCertificate, needsReissue, spkiPin } from './certificate';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-03-10T12:00:00.000Z');
const NAMES = ['office-pc', 'office-pc.local'];
const ADDRESSES = ['127.0.0.1', '192.168.20.5'];
const key = createHostKey();
const issue = (over: Partial<Parameters<typeof issueCertificate>[0]> = {}) =>
  issueCertificate({ privateKey: key, names: NAMES, addresses: ADDRESSES, now: NOW, ...over });

/** The values inside one DER value, each with its tag, contents and whole encoding. */
function read(der: Buffer): { tag: number; body: Buffer; whole: Buffer }[] {
  const out = [];
  for (let at = 0; at < der.length; ) {
    let length = der[at + 1]!;
    let start = at + 2;
    if (length & 0x80) {
      const count = length & 0x7f;
      length = der.readUIntBE(start, count);
      start += count;
    }
    out.push({ tag: der[at]!, body: der.subarray(start, start + length), whole: der.subarray(at, start + length) });
    at = start + length;
  }
  return out;
}

/** The fields of the to-be-signed part, in order. */
const tbsOf = (pem: string) => read(read(read(new X509Certificate(pem).raw)[0]!.body)[0]!.body);

test('DER lengths take one byte to 127, then as few more as hold them', () => {
  const head = (n: number) => {
    const out = derValue(0x04, Buffer.alloc(n));
    return out.subarray(0, out.length - n).toString('hex');
  };
  assert.equal(head(0), '0400');
  assert.equal(head(127), '047f');
  assert.equal(head(128), '048180');
  assert.equal(head(255), '0481ff');
  assert.equal(head(256), '04820100');
  assert.equal(head(65535), '0482ffff');
  assert.equal(head(65536), '0483010000');
});

test('DER integers are positive and have no spare leading zeros', () => {
  const int = (hex: string) => derInteger(Buffer.from(hex, 'hex')).toString('hex');
  assert.equal(int('7f'), '02017f');
  assert.equal(int('80'), '02020080');
  assert.equal(int('0080'), '02020080');
  assert.equal(int('00007f'), '02017f');
  assert.equal(int('000102'), '02020102');
  assert.equal(int('0000'), '020100');
  assert.equal(int(''), '020100');
});

test('serial numbers stay positive, with the top bit set and with leading zeros', () => {
  const serial = (hex: string) => new X509Certificate(issue({ serial: Buffer.from(hex, 'hex') })).serialNumber;
  assert.equal(serial('ff01'), 'FF01');
  assert.equal(serial('0000017f'), '017F');
  assert.deepEqual(tbsOf(issue({ serial: Buffer.from('80', 'hex') }))[1]!.body, Buffer.from('0080', 'hex'));
  assert.equal(serial('7f' + 'ff'.repeat(19)).length, 40);
  for (const bad of ['', '00', '0000', '80' + '00'.repeat(19), '01'.repeat(21)])
    assert.throws(() => serial(bad), /serial number/, bad);
  const random = [1, 2, 3, 4].map(() => new X509Certificate(issue()).serialNumber);
  assert.equal(new Set(random).size, 4);
  for (const s of random) assert.match(s, /^[0-9A-F]{2,32}$/);
});

test('the certificate holds the version, names, dates, key and signature', () => {
  const pem = issue({ names: [...NAMES, 'OFFICE-PC'], addresses: [...ADDRESSES, '127.0.0.1'] });
  const cert = new X509Certificate(pem);
  assert.equal(cert.subject, 'CN=redcolumn host');
  assert.equal(cert.issuer, cert.subject);
  assert.equal(cert.ca, false);
  assert.equal(cert.subjectAltName, 'DNS:office-pc, DNS:office-pc.local, IP Address:127.0.0.1, IP Address:192.168.20.5');
  assert.deepEqual(cert.keyUsage, ['1.3.6.1.5.5.7.3.1']); // Node's name for the extended key usage
  assert.equal(cert.validFromDate.toISOString(), '2026-03-09T12:00:00.000Z');
  assert.equal(cert.validToDate.getTime() - cert.validFromDate.getTime(), 397 * DAY);
  assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1');
  assert.deepEqual(
    cert.publicKey.export({ type: 'spki', format: 'der' }),
    createPublicKey(key).export({ type: 'spki', format: 'der' }),
  );
  assert.equal(cert.verify(createPublicKey(key)), true);

  const tbs = tbsOf(pem);
  assert.equal(tbs[0]!.whole.toString('hex'), 'a003020102'); // version 3
  assert.equal(tbs[2]!.whole.toString('hex'), '300a06082a8648ce3d040302'); // ecdsa-with-SHA256
  const extensions = read(read(tbs[7]!.body)[0]!.body).map((e) => {
    const parts = read(e.body);
    return [parts[0]!.body.toString('hex'), parts.length === 3 ? parts[1]!.body.toString('hex') : 'not critical', parts.at(-1)!.body.toString('hex')];
  });
  assert.deepEqual(extensions.slice(0, 3), [
    ['551d13', 'ff', '3000'], // basicConstraints: critical, not a CA
    ['551d0f', 'ff', '03020780'], // keyUsage: critical, digitalSignature only
    ['551d25', 'not critical', '300a06082b06010505070301'], // serverAuth
  ]);
  assert.equal(extensions.length, 4);
  assert.deepEqual(extensions[3]!.slice(0, 2), ['551d11', 'not critical']);
});

test('dates are UTCTime up to 2049 and GeneralizedTime from 2050', () => {
  const times = (now: string) => read(tbsOf(issue({ now: new Date(now) }))[4]!.body).map((t) => [t.tag, t.body.toString()]);
  // notBefore is a day before `now`.
  assert.deepEqual(times('2049-01-01T00:00:00.999Z'), [[0x17, '481231000000Z'], [0x18, '20500201000000Z']]);
  assert.deepEqual(times('2050-01-01T23:59:59Z'), [[0x17, '491231235959Z'], [0x18, '20510201235959Z']]);
  assert.deepEqual(times('2050-01-02T00:00:00Z'), [[0x18, '20500101000000Z'], [0x18, '20510202000000Z']]);
  assert.equal(new X509Certificate(issue({ now: new Date('2049-01-01T00:00:00Z') })).validToDate.toISOString(), '2050-02-01T00:00:00.000Z');
  assert.throws(() => issue({ now: new Date('nonsense') }), /./);
  assert.throws(() => issue({ now: new Date('1900-01-01T00:00:00Z') }), /clock/);
});

test('names and addresses are checked', () => {
  const badNames = ['', 'a b', '20241', 'pc.20241', '0xcafe', '-pc', 'pc-', 'pc..local', 'pc.local.', '*.local', '10.0.0.1', 'pc,DNS:other', 'pc\n', 'Kitchen', 'a'.repeat(64), 'a.'.repeat(127) + 'a'];
  for (const name of badNames) {
    assert.equal(isHostName(name), false, JSON.stringify(name));
    assert.throws(() => issue({ names: [name] }), /host name/, JSON.stringify(name));
  }
  for (const name of ['STUDIO_PC', 'studio_pc.local', '20241.local', 'pc-20241', 'a'.repeat(63)]) {
    assert.equal(isHostName(name), true, name);
    assert.equal(new X509Certificate(issue({ names: [name], addresses: [] })).subjectAltName, `DNS:${name.toLowerCase()}`);
  }
  for (const address of ['', '10.0.0', '10.0.0.256', '010.0.0.1', '::1', 'office-pc', '10.0.0.1 '])
    assert.throws(() => issue({ addresses: [address] }), /IPv4/, JSON.stringify(address));
  assert.throws(() => issue({ names: [], addresses: [] }), /needs a host name/);
});

test('only a P-256 private key is accepted, and no error repeats it', () => {
  const pkcs8 = { type: 'pkcs8', format: 'pem' } as const;
  const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export(pkcs8).toString();
  const ed = generateKeyPairSync('ed25519').privateKey.export(pkcs8).toString();
  const secretLine = key.split('\n')[1]!;
  const damaged = key.replace(secretLine, secretLine.slice(0, 20) + '!!');
  for (const bad of [p384, ed, damaged, secretLine, '']) {
    assert.throws(
      () => issue({ privateKey: bad }),
      (e: Error) => e.message === 'The host key is not a P-256 private key.' && e.cause === undefined,
    );
  }
  assert.throws(() => spkiPin(key), (e: Error) => e.message === 'That is not an X.509 certificate.' && e.cause === undefined);
});

// A certificate made by OpenSSL. The pin was worked out from it with:
//   openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64
// then written as base64url without padding.
const FIXTURE = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS+gAwIBAgIUK3ar74zObVoRUb1j6kVqMBK9c70wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPZml4dHVyZS5leGFtcGxlMB4XDTI2MTIyMzEyMTQ1N1oXDTM2
MTIyMDEyMTQ1N1owGjEYMBYGA1UEAwwPZml4dHVyZS5leGFtcGxlMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAE/3mKV39XzgmtwpMa5UgsbhFq84SYCKG2QhEe17vo
bE2tZTd2DgoyKq2AGMzMJBGOhfEYWSX8lCaZ16urcIx7+aNTMFEwHQYDVR0OBBYE
FLU7hgbP1//XrR2B+Zd/YAMHcwHUMB8GA1UdIwQYMBaAFLU7hgbP1//XrR2B+Zd/
YAMHcwHUMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAOH7JS+K
OVFNGw0ijoYQyGHUkOm1cOEnhTlZ1XN7RssUAiAe8i3MK/sHi/R0saNaB4hI1K67
MKOWYPWC6dOZvv1jsQ==
-----END CERTIFICATE-----
`;

test('the pin is the base64url SHA-256 of SubjectPublicKeyInfo', () => {
  assert.equal(spkiPin(FIXTURE), 'YpUTOxciL_jmQln0tM1SZJrX0axL7FJbcJeohABcJLY');
  assert.equal(spkiPin(new X509Certificate(FIXTURE).raw), 'YpUTOxciL_jmQln0tM1SZJrX0axL7FJbcJeohABcJLY');
  // And for one of ours, from the bytes in the certificate itself.
  const pem = issue();
  const expected = createHash('sha256').update(tbsOf(pem)[6]!.whole).digest('base64url');
  assert.equal(spkiPin(pem), expected);
  assert.equal(expected.length, 43);
  for (const bad of ['', 'not a certificate', FIXTURE.slice(0, 200), Buffer.alloc(0), Buffer.from([0x30, 0x03, 1, 2, 3])])
    assert.throws(() => spkiPin(bad), /not an X\.509 certificate/);
});

test('a certificate whose public key is damaged gives the same kind of error, not a pin', () => {
  const der = Buffer.from(new X509Certificate(issue()).raw);
  const spki = tbsOf(issue())[6]!.whole;
  const at = der.indexOf(spki);
  assert.ok(at > 0);
  der[at + spki.length - 1]! ^= 1; // the point is no longer on the curve
  assert.doesNotThrow(() => new X509Certificate(der));
  assert.throws(() => spkiPin(der), (e: Error) => e.message === 'The public key in that certificate cannot be read.' && e.cause === undefined);
  assert.equal(needsReissue(der, spkiPin(issue()), NAMES, ADDRESSES, NOW), true);
});

test('random serial numbers are long and differ', () => {
  const serials = Array.from({ length: 20 }, () => new X509Certificate(issue()).serialNumber);
  assert.equal(new Set(serials).size, 20);
  // 16 random bytes: one in 2^32 starts with four zero bytes.
  for (const s of serials) assert.ok(s.length > 24, s);
});

test('reissuing with the same key keeps the pin; another key has another', () => {
  const first = issue();
  const later = issue({ now: new Date(NOW.getTime() + 380 * DAY), names: ['new-name'], addresses: ['10.1.2.3'] });
  assert.notEqual(first, later);
  assert.equal(spkiPin(later), spkiPin(first));
  assert.notEqual(spkiPin(issue({ privateKey: createHostKey() })), spkiPin(first));
});

test('a certificate is reissued near its end or when the names or addresses change', () => {
  const pem = issue();
  const end = new X509Certificate(pem).validToDate.getTime();
  const needs = (names: string[], addresses: string[], now = NOW) => needsReissue(pem, spkiPin(pem), names, addresses, now);
  assert.equal(needs(NAMES, ADDRESSES), false);
  assert.equal(needs(['OFFICE-PC.local', 'office-pc', 'office-pc'], [...ADDRESSES].reverse()), false);
  assert.equal(needs(NAMES, ADDRESSES, new Date(end - 30 * DAY)), false);
  assert.equal(needs(NAMES, ADDRESSES, new Date(end - 30 * DAY + 1)), true);
  assert.equal(needs(NAMES, ADDRESSES, new Date(end + DAY)), true);
  assert.equal(needs(NAMES, ADDRESSES, new Date(NOW.getTime() - 2 * DAY)), true); // not started yet
  assert.equal(needs(['office-pc'], ADDRESSES), true);
  assert.equal(needs([...NAMES, 'other'], ADDRESSES), true);
  assert.equal(needs(NAMES, ['127.0.0.1']), true);
  assert.equal(needs(NAMES, ['127.0.0.1', '192.168.20.6']), true);
  // A certificate with no names, on a day it is valid.
  assert.equal(needsReissue(FIXTURE, spkiPin(FIXTURE), NAMES, ADDRESSES, new Date('2027-06-01T00:00:00Z')), true);
  assert.equal(needsReissue(pem, spkiPin(FIXTURE), NAMES, ADDRESSES, NOW), true); // another key
  assert.equal(needsReissue('junk', spkiPin(pem), NAMES, ADDRESSES, NOW), true);
  assert.throws(() => needs(NAMES, ADDRESSES, new Date('nonsense')), /not a date/);
  assert.throws(() => needs(['a b'], ADDRESSES), /host name/);
});

/** A TLS handshake on 127.0.0.1 with `ca` as the only trusted certificate and hostname checking on. */
async function handshake(serverCert: string, ca: string, servername?: string): Promise<string> {
  const server = createServer({ key, cert: serverCert, minVersion: 'TLSv1.2' }, (socket) => socket.end());
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    return await new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port, ca, ...(servername ? { servername } : {}) }, () => {
        resolve(socket.authorized ? 'ok' : String(socket.authorizationError));
        socket.destroy();
      });
      socket.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    });
  } finally {
    server.close();
  }
}

test('a TLS client that trusts the certificate connects by name and by address, and only those', async () => {
  const pem = issue({ now: new Date() });
  assert.equal(await handshake(pem, pem, 'office-pc'), 'ok');
  assert.equal(await handshake(pem, pem, 'office-pc.local'), 'ok');
  assert.equal(await handshake(pem, pem), 'ok'); // no server name: the address is checked
  assert.equal(await handshake(pem, pem, 'not-listed.example'), 'ERR_TLS_CERT_ALTNAME_INVALID');
  const namesOnly = issue({ now: new Date(), addresses: [] });
  assert.equal(await handshake(namesOnly, namesOnly), 'ERR_TLS_CERT_ALTNAME_INVALID');
  const otherKey = issue({ now: new Date(), privateKey: createHostKey() });
  assert.notEqual(await handshake(pem, otherKey, 'office-pc'), 'ok');
});
