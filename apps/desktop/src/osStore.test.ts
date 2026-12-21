import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { cleanLabel, encodePowerShell, issuersOf, OsStore, parseFindIdentity, parseWindowsListing, parseWindowsSignature, pemCertificates, signsDocuments, spawnRunner, storeOfRef, windowsPowerShell, type RunResult, type Runner } from './osStore.ts';
import { ecdsaToDer, MAX_ECDSA_RAW } from './der.ts';
import { TokenService } from './token.ts';
import { makeTempDir } from './safe.ts';

/**
 * Certificates made with OpenSSL for these tests: a CA, a person's certificate it issued (email
 * protection), and a self-signed code signing certificate (not a Digital ID). OpenSSL is on every
 * Mac and Linux runner; without it the tests that need certificates are skipped.
 */
const dir = makeTempDir('rc-osstore-');
after(() => rmSync(dir, { recursive: true, force: true }));
const openssl = ['/usr/bin/openssl', 'openssl'].find((p) => {
  try {
    execFileSync(p, ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
const run = (args: string[]) => execFileSync(openssl!, args, { cwd: dir, stdio: 'pipe' });
const conf = (name: string, body: string) => {
  const file = path.join(dir, `${name}.cnf`);
  writeFileSync(file, `[req]\ndistinguished_name = dn\n[dn]\n[ext]\n${body}\n`);
  return file;
};
const pem = (name: string) => readFileSync(path.join(dir, `${name}.pem`), 'utf8');
const der = (name: string) => new Uint8Array(new X509Certificate(pem(name)).raw);

const made = (() => {
  if (!openssl) return false;
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Store Test CA', '-config', conf('ca', 'basicConstraints = critical, CA:true\nkeyUsage = keyCertSign, cRLSign'), '-extensions', 'ext']);
  run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'person.key', '-out', 'person.csr', '-subj', '/CN=Pat Example']);
  run(['x509', '-req', '-in', 'person.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'person.pem', '-days', '2', '-extfile', conf('person', 'extendedKeyUsage = emailProtection\nkeyUsage = digitalSignature, nonRepudiation'), '-extensions', 'ext']);
  // A named-curve key made on its own: `security import` refuses LibreSSL's `req -newkey ec` keys.
  run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ec.key']);
  run(['req', '-x509', '-new', '-key', 'ec.key', '-out', 'ec.pem', '-days', '2', '-subj', '/CN=Pat EC', '-config', conf('ec', 'keyUsage = digitalSignature'), '-extensions', 'ext']);
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'code.key', '-out', 'code.pem', '-days', '2', '-subj', '/CN=Code Signer', '-config', conf('code', 'extendedKeyUsage = codeSigning'), '-extensions', 'ext']);
  return true;
})();
const noCerts = made ? false : 'OpenSSL is not installed';
const sha1 = (d: Uint8Array) => createHash('sha1').update(d).digest('hex');

test('parseFindIdentity reads each identity once, with or without a trust problem', () => {
  // The shape of `security find-identity` (no -v): every identity, then the valid ones again.
  const text = [
    'Policy: X.509 Basic',
    '  Matching identities',
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Pat Example"',
    '  2) 89ABCDEF0123456789ABCDEF0123456789ABCDEF "Self Made" (CSSMERR_TP_NOT_TRUSTED)',
    '     2 identities found',
    '',
    '  Valid identities only',
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Pat Example"',
    '     1 valid identities found',
    '',
  ].join('\n');
  assert.deepEqual(parseFindIdentity(text), [
    { sha1: '0123456789abcdef0123456789abcdef01234567', name: 'Pat Example' },
    { sha1: '89abcdef0123456789abcdef0123456789abcdef', name: 'Self Made' },
  ]);
  assert.deepEqual(parseFindIdentity('Policy: X.509 Basic\n  Matching identities\n     0 identities found\n'), []);
});

test('parseWindowsListing sorts certificates with a key from CAs and skips anything else', () => {
  const a = Buffer.from([1, 2, 3]).toString('base64');
  const b = Buffer.from([4, 5]).toString('base64');
  const listing = `K ${a}\r\nWARNING: something\r\nC ${b}\r\n\r\n`;
  assert.deepEqual(parseWindowsListing(listing), { keys: [new Uint8Array([1, 2, 3])], pool: [new Uint8Array([4, 5])] });
});

test('parseWindowsSignature keeps an RSA signature and turns ECDSA r‖s into DER', () => {
  assert.deepEqual(parseWindowsSignature(`RSA ${Buffer.from([9, 8, 7]).toString('base64')}`), new Uint8Array([9, 8, 7]));
  // r = 0x01 (padded to 2 bytes), s = 0x80 0x00 (top bit set: a leading 00 keeps it positive).
  const r = Buffer.from([0x00, 0x01]);
  const s = Buffer.from([0x80, 0x00]);
  assert.deepEqual(Buffer.from(parseWindowsSignature(`EC ${Buffer.concat([r, s]).toString('base64')}\r\n`)), Buffer.from([0x30, 0x08, 0x02, 0x01, 0x01, 0x02, 0x03, 0x00, 0x80, 0x00]));
  assert.throws(() => parseWindowsSignature(''), /did not sign/);
  // Three bytes cannot be r and s of one length.
  assert.throws(() => parseWindowsSignature('EC AAAA'), /did not sign/);
});

test('encodePowerShell is base64 of UTF-16LE, as -EncodedCommand wants', () => {
  assert.equal(encodePowerShell('ab'), Buffer.from([0x61, 0, 0x62, 0]).toString('base64'));
});

test('pemCertificates, issuersOf and signsDocuments', { skip: noCerts }, () => {
  const text = `SHA-1 hash: X\n${pem('person')}\nsomething else\n${pem('ca')}${pem('code')}`;
  const all = pemCertificates(text);
  assert.deepEqual(all, [der('person'), der('ca'), der('code')]);
  assert.deepEqual(issuersOf(der('person'), all), [der('ca')]);
  assert.deepEqual(issuersOf(der('code'), all), []);
  assert.equal(signsDocuments(der('person')), true);
  assert.equal(signsDocuments(der('ec')), true, 'no extended key usage: any use');
  assert.equal(signsDocuments(der('code')), false);
  assert.equal(signsDocuments(der('ca')), false);
});

/** A fake `security`/keychain-sign/PowerShell: answers by command, records what it was asked. */
function fakeRunner(answers: (command: string, args: string[], options?: { input?: Uint8Array; env?: Record<string, string> }) => RunResult) {
  const calls: { command: string; args: string[]; input?: Uint8Array; env?: Record<string, string> }[] = [];
  const runner: Runner = async (command, args, options) => {
    calls.push({ command, args, ...options });
    return answers(command, args, options);
  };
  return { runner, calls };
}

test('Keychain IDs are listed with their chain, code signing identities left out', { skip: noCerts }, async () => {
  const person = sha1(der('person')).toUpperCase();
  const code = sha1(der('code')).toUpperCase();
  const { runner } = fakeRunner((_c, args) => {
    if (args[0] === 'find-identity') return { code: 0, stdout: Buffer.from(`  1) ${person} "Pat Example"\n  2) ${code} "Code Signer"\n`) };
    return { code: 0, stdout: Buffer.from(pem('code') + pem('ca') + pem('person')) };
  });
  const store = new OsStore({ platform: 'darwin', run: runner });
  const list = await store.certificates();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.sha1, person.toLowerCase());
  assert.equal(list[0]!.label, 'Pat Example');
  assert.deepEqual(list[0]!.certificate, der('person'));
  assert.deepEqual(list[0]!.others, [der('ca')]);
});

test('Windows IDs come from the listing; signing hands PowerShell the thumbprint, hash and digest, never a script built from them', { skip: noCerts }, async () => {
  const digest = createHash('sha256').update('signed attributes').digest();
  const b64 = (d: Uint8Array) => Buffer.from(d).toString('base64');
  const { runner, calls } = fakeRunner((_c, _a, options) => (options?.env ? { code: 0, stdout: Buffer.from(`RSA ${Buffer.from('sig').toString('base64')}`) } : { code: 0, stdout: Buffer.from(`K ${b64(der('person'))}\nK ${b64(der('code'))}\nC ${b64(der('ca'))}\n`) }));
  const store = new OsStore({ platform: 'win32', run: runner });
  const list = await store.certificates();
  assert.deepEqual(
    list.map((c) => [c.label, c.others.length]),
    [['Pat Example', 1]],
  );
  const signature = await store.sign(list[0]!.sha1, 'SHA-256', digest);
  assert.deepEqual(Buffer.from(signature), Buffer.from('sig'));
  const signCall = calls[1]!;
  assert.equal(signCall.command, windowsPowerShell());
  assert.equal(signCall.env!.RC_SIGN, `${list[0]!.sha1.toUpperCase()} SHA256 ${digest.toString('base64')}`);
  // The script is fixed: the same for every ID and digest.
  const listScript = calls[0]!.args.at(-1);
  assert.notEqual(signCall.args.at(-1), listScript);
  assert.ok(!Buffer.from(signCall.args.at(-1)!, 'base64').toString('utf16le').includes(list[0]!.sha1.toUpperCase()));
});

test('OsStore refuses a malformed reference or digest before running anything, and explains exit codes', async () => {
  const { runner, calls } = fakeRunner(() => ({ code: 3, stdout: Buffer.alloc(0) }));
  const store = new OsStore({ platform: 'darwin', run: runner, helper: '/x/keychain-sign' });
  await assert.rejects(store.sign('not-hex', 'SHA-256', new Uint8Array(32)), /not on this computer/);
  await assert.rejects(store.sign('a'.repeat(40), 'SHA-256', new Uint8Array(31)), /not something to sign/);
  assert.equal(calls.length, 0);
  await assert.rejects(store.sign('a'.repeat(40), 'SHA-256', new Uint8Array(32)), /cancelled/);
  assert.deepEqual(calls[0]!.args, ['a'.repeat(40), 'SHA-256']);
  await assert.rejects(new OsStore({ platform: 'darwin', run: runner }).sign('a'.repeat(40), 'SHA-256', new Uint8Array(32)), /cannot sign with Keychain IDs/);
  assert.equal(new OsStore({ platform: 'linux', run: runner }).kind, null);
});

test('TokenService lists store IDs beside cards and signs with them without a PIN', { skip: noCerts }, async () => {
  let asked: { sha1: string; hash: string; digest: Uint8Array } | null = null;
  const fake = {
    kind: 'windows',
    name: 'Windows certificate store',
    certificates: async () => [{ sha1: 'ab'.repeat(20), label: 'Pat Example', certificate: der('person'), others: [der('ca')] }],
    sign: async (s: string, hash: string, digest: Uint8Array) => {
      asked = { sha1: s, hash, digest };
      return new Uint8Array(Buffer.from('signature'));
    },
  } as unknown as OsStore;
  const service = new TokenService(path.join(dir, 'drivers.json'), [], fake);
  const { certificates, problems } = await service.certificates();
  assert.deepEqual(problems, []);
  assert.equal(certificates.length, 1);
  const c = certificates[0]!;
  assert.equal(c.store, 'windows');
  assert.equal(c.pinPad, true);
  assert.deepEqual(JSON.parse(c.ref), { m: 'os:windows', k: 'ab'.repeat(20) });
  const data = new TextEncoder().encode('signed attributes');
  await assert.rejects(service.sign(c.ref, 'SHA-256', data, '1234'), /does not take a PIN/);
  assert.deepEqual(Buffer.from(await service.sign(c.ref, 'SHA-256', data, null)), Buffer.from('signature'));
  assert.deepEqual(asked, { sha1: 'ab'.repeat(20), hash: 'SHA-256', digest: createHash('sha256').update(data).digest() });
  // The main process asks the person before a Windows store ID signs (Windows itself does not).
  assert.equal(storeOfRef(c.ref), 'windows');
});

test('storeOfRef names the store of an OS key reference, and nothing for a card key or junk', () => {
  assert.equal(storeOfRef(JSON.stringify({ m: 'os:windows', k: 'ab'.repeat(20) })), 'windows');
  assert.equal(storeOfRef(JSON.stringify({ m: 'os:keychain', k: 'ab'.repeat(20) })), 'keychain');
  assert.equal(storeOfRef(JSON.stringify({ m: 'known:/usr/lib/opensc-pkcs11.so', t: 'x', k: '01' })), null);
  assert.equal(storeOfRef('not json'), null);
  assert.equal(storeOfRef('null'), null);
  assert.equal(storeOfRef(42), null);
});

test('OsStore.sign accepts only the exact reference and hash forms, whatever the page sent', async () => {
  const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: Buffer.from('x') }));
  const store = new OsStore({ platform: 'win32', run: runner });
  const ok = 'ab'.repeat(20);
  for (const bad of ['', 'AB'.repeat(20), `${ok} `, `${ok}\n`, `${ok.slice(1)}`, `${ok}0`, `"; calc; "${'a'.repeat(34)}`, '..\\'.repeat(14), 5 as unknown as string, null as unknown as string]) {
    await assert.rejects(store.sign(bad, 'SHA-256', new Uint8Array(32)), /not on this computer/, JSON.stringify(bad));
  }
  for (const bad of ['SHA-1', 'sha-256', 'SHA256', 'SHA-256 SHA-512', '__proto__', 'constructor', 'toString', '', 5 as unknown as string]) {
    await assert.rejects(store.sign(ok, bad as 'SHA-256', new Uint8Array(32)), /not something to sign/, JSON.stringify(bad));
  }
  await assert.rejects(store.sign(ok, 'SHA-384', new Uint8Array(32)), /not something to sign/);
  await assert.rejects(store.sign(ok, 'SHA-256', [1, 2, 3] as unknown as Uint8Array), /not something to sign/);
  assert.equal(calls.length, 0, 'nothing was run');
});

test('a signature that is empty, huge or malformed is not accepted', async () => {
  const ok = 'ab'.repeat(20);
  const sign = (win: boolean, stdout: Buffer) => new OsStore({ platform: win ? 'win32' : 'darwin', helper: '/x/keychain-sign', run: async () => ({ code: 0, stdout }) }).sign(ok, 'SHA-256', new Uint8Array(32));
  await assert.rejects(sign(false, Buffer.alloc(0)), /did not sign/);
  await assert.rejects(sign(false, Buffer.alloc(1025)), /did not sign/);
  assert.equal((await sign(false, Buffer.alloc(1024, 7))).length, 1024);
  await assert.rejects(sign(true, Buffer.from(`RSA ${Buffer.alloc(1025).toString('base64')}`)), /did not sign/);
  await assert.rejects(sign(true, Buffer.from(`RSA ${'A'.repeat(1_000_000)}`)), /did not sign/);
  await assert.rejects(sign(true, Buffer.from('RSA ')), /did not sign/);
  await assert.rejects(sign(true, Buffer.from(`EC ${Buffer.alloc(133, 1).toString('base64')}`)), /did not sign/);
  await assert.rejects(sign(true, Buffer.from(`EC ${Buffer.alloc(0).toString('base64')}A==`)), /did not sign/);
  await assert.rejects(sign(true, Buffer.from('DSA AAAA')), /did not sign/);
});

test('the parsers survive hostile and truncated output', () => {
  // Truncated and garbage input gives nothing, never an exception.
  assert.deepEqual(parseFindIdentity('  1) 0123456789ABCDEF0123456789ABCDEF0123456'), []);
  assert.deepEqual(parseFindIdentity(`  1) ${'A'.repeat(40)} "${'x'.repeat(100_000)}"`), []);
  assert.deepEqual(parseFindIdentity('\u0000\uffff'.repeat(1000)), []);
  assert.deepEqual(pemCertificates('-----BEGIN CERTIFICATE-----\nAAAA'), []);
  assert.deepEqual(pemCertificates('-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----'), []);
  assert.deepEqual(pemCertificates(`-----BEGIN CERTIFICATE-----${'A'.repeat(200_000)}-----END CERTIFICATE-----`), [], 'bigger than any certificate');
  assert.deepEqual(parseWindowsListing(`K ${'A'.repeat(200_000)}\nC !!!\nK`), { keys: [], pool: [] });
  // Many begin markers with no end marker do not take quadratic time.
  const started = Date.now();
  assert.deepEqual(pemCertificates('-----BEGIN CERTIFICATE-----\nAAAA\n'.repeat(20_000)), []);
  assert.ok(Date.now() - started < 2000, 'linear time');
  // At most MAX_CERTIFICATES identities and certificates are kept.
  const many = Array.from({ length: 5000 }, (_, i) => `  ${i + 1}) ${i.toString(16).padStart(40, '0')} "n"`).join('\n');
  assert.equal(parseFindIdentity(many).length, 2000);
  assert.equal(parseWindowsListing(Array.from({ length: 5000 }, () => `K ${Buffer.from([1]).toString('base64')}`).join('\n')).keys.length, 2000);
});

test('labels from the system lose control and direction characters and are cut short', () => {
  assert.equal(cleanLabel('Pat\u0000 \u001b[31mExample\u202e\n'), 'Pat [31mExample');
  assert.equal(cleanLabel('x'.repeat(5000)).length, 200);
  assert.deepEqual(parseFindIdentity(`  1) ${'a'.repeat(40)} "Pat\u202eExample"`), [{ sha1: 'a'.repeat(40), name: 'PatExample' }]);
});

test('windowsPowerShell is the System32 one, and a strange SystemRoot is not used', () => {
  assert.equal(windowsPowerShell({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(windowsPowerShell({ windir: 'D:\\WINNT\\' }), 'D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const root of ['', 'Windows', '..\\x', 'C:\\Win"dows', 'C:\\a;b', '\\\\host\\share', 'C:\\a\nb']) assert.equal(windowsPowerShell({ SystemRoot: root }), 'powershell.exe', root);
  assert.equal(windowsPowerShell({}), 'powershell.exe');
});

test('spawnRunner passes arguments as they are (no shell) and refuses output beyond the limit', async () => {
  const hostile = '$(echo pwned); `id` && echo "x" | cat > nul';
  const r = await spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', hostile]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.toString(), hostile);
  const echoed = await spawnRunner(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: new Uint8Array([1, 2, 3]) });
  assert.deepEqual([...echoed.stdout], [1, 2, 3]);
  const env = await spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.env.RC_SIGN ?? "")'], { env: { RC_SIGN: 'v' } });
  assert.equal(env.stdout.toString(), 'v');
  // The program exiting without reading a large input is not our failure.
  assert.equal((await spawnRunner(process.execPath, ['-e', '0'], { input: new Uint8Array(1_000_000) })).code, 0);
  await assert.rejects(spawnRunner(process.execPath, ['-e', 'const b = Buffer.alloc(1 << 20, 65); for (let i = 0; i < 40; i++) process.stdout.write(b)']), /more than expected/);
  await assert.rejects(spawnRunner('/nonexistent/program-for-test', []), /ENOENT/);
});

test('a program that fails or is stopped gives a plain error, not its output', async () => {
  const run: Runner = async () => ({ code: -1, stdout: Buffer.from('secret key material') });
  await assert.rejects(new OsStore({ platform: 'win32', run }).sign('ab'.repeat(20), 'SHA-256', new Uint8Array(32)), (e: Error) => /did not sign \(code -1\)/.test(e.message) && !/secret/.test(e.message));
  await assert.rejects(new OsStore({ platform: 'win32', run: async () => ({ code: 4, stdout: Buffer.alloc(0) }) }).sign('ab'.repeat(20), 'SHA-256', new Uint8Array(32)), /neither RSA nor ECDSA/);
});

test('ecdsaToDer builds minimal INTEGERs and refuses anything that is not two halves of at most 66 bytes', () => {
  // r = 0, s = 0 (one byte each): the smallest signature, both INTEGER 0.
  assert.deepEqual([...ecdsaToDer(Buffer.from([0, 0]))], [0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00]);
  // r = ff 00 (top bit set: a leading 00 is added), s = 00 7f (leading zero dropped).
  assert.deepEqual([...ecdsaToDer(Buffer.from([0xff, 0x00, 0x00, 0x7f]))], [0x30, 0x08, 0x02, 0x03, 0x00, 0xff, 0x00, 0x02, 0x01, 0x7f]);
  // P-521: two 66-byte halves with the top bit set: each INTEGER is 2 + 67 bytes, so the SEQUENCE (138 bytes) needs the 0x81 length form.
  const p521 = ecdsaToDer(Buffer.alloc(MAX_ECDSA_RAW, 0xff));
  assert.deepEqual([...p521.subarray(0, 5)], [0x30, 0x81, 0x8a, 0x02, 0x43]);
  assert.equal(p521.length, 3 + 138);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(3), Buffer.alloc(MAX_ECDSA_RAW + 2), Buffer.alloc(1 << 20)]) assert.throws(() => ecdsaToDer(bad), /not an ECDSA signature/, `${bad.length} bytes`);
});

test('issuersOf ignores pool entries that are not certificates', { skip: noCerts }, () => {
  assert.deepEqual(issuersOf(der('person'), [new Uint8Array([1, 2, 3]), new Uint8Array(0)]), []);
});
