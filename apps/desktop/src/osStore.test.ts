import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { encodePowerShell, issuersOf, OsStore, parseFindIdentity, parseWindowsListing, parseWindowsSignature, pemCertificates, signsDocuments, storeOfRef, type RunResult, type Runner } from './osStore.ts';
import { TokenService } from './token.ts';

/**
 * Certificates made with OpenSSL for these tests: a CA, a person's certificate it issued (email
 * protection), and a self-signed code signing certificate (not a Digital ID). OpenSSL is on every
 * Mac and Linux runner; without it the tests that need certificates are skipped.
 */
const dir = mkdtempSync(path.join(os.tmpdir(), 'rc-osstore-'));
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
  run(['req', '-x509', '-new', '-key', 'ec.key', '-out', 'ec.pem', '-days', '2', '-subj', '/CN=Pat EC']);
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
  assert.equal(signCall.command, 'powershell.exe');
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

/**
 * The real Keychain path on a Mac: a temporary keychain (created here and deleted after; the login
 * keychain is never touched or searched) holding an RSA and an EC identity, listed with `security`
 * and signed with keychain-sign compiled from native/keychain-sign.swift.
 */
const helperSource = path.join(import.meta.dirname, '..', 'native', 'keychain-sign.swift');
const keychainReady = (() => {
  if (process.platform !== 'darwin' || !made) return false;
  try {
    execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('signs with RSA and EC identities in a temporary keychain', { skip: keychainReady ? false : 'needs macOS with swiftc and OpenSSL' }, async () => {
  const helper = path.join(dir, 'keychain-sign');
  execFileSync('xcrun', ['swiftc', '-O', '-o', helper, helperSource], { stdio: 'pipe' });
  const keychain = path.join(dir, 'test.keychain');
  const password = 'test-keychain';
  execFileSync('/usr/bin/security', ['create-keychain', '-p', password, keychain]);
  try {
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', password, keychain]);
    for (const name of ['person', 'ec']) {
      // LibreSSL's PKCS#12 (3DES) is what `security import` reads on every macOS.
      execFileSync('/usr/bin/openssl', ['pkcs12', '-export', '-inkey', `${name}.key`, '-in', `${name}.pem`, '-out', `${name}.p12`, '-passout', 'pass:pw'], { cwd: dir, stdio: 'pipe' });
      // -A: any program may use the key without asking, so nothing waits for a person.
      execFileSync('/usr/bin/security', ['import', path.join(dir, `${name}.p12`), '-k', keychain, '-P', 'pw', '-A'], { stdio: 'pipe' });
    }
    execFileSync('/usr/bin/security', ['import', path.join(dir, 'ca.pem'), '-k', keychain], { stdio: 'pipe' });
    const store = new OsStore({ platform: 'darwin', helper, keychain });
    const list = await store.certificates();
    assert.deepEqual(list.map((c) => c.sha1).sort(), [sha1(der('person')), sha1(der('ec'))].sort());
    assert.deepEqual(list.find((c) => c.sha1 === sha1(der('person')))!.others, [der('ca')]);

    const data = new TextEncoder().encode('the signed attributes of a CMS');
    for (const [name, hash] of [
      ['person', 'SHA-256'],
      ['ec', 'SHA-256'],
      ['person', 'SHA-512'],
    ] as const) {
      const digest = createHash(hash.replace('-', '').toLowerCase()).update(data).digest();
      const signature = await store.sign(sha1(der(name)), hash, digest);
      // RSA PKCS #1 v1.5 or a DER ECDSA-Sig-Value: what a CMS SignerInfo carries, checked over the data.
      const key = createPublicKey(pem(name));
      assert.ok(verify(hash.replace('-', '').toLowerCase(), data, key, signature), `${name} ${hash}`);
    }
    await assert.rejects(store.sign('0'.repeat(40), 'SHA-256', new Uint8Array(32)), /no longer in the Keychain/);
  } finally {
    execFileSync('/usr/bin/security', ['delete-keychain', keychain]);
  }
  assert.equal(existsSync(keychain), false);
});
