import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  decryptTotpSecret,
  deriveTotpKeys,
  encryptTotpSecret,
  generateRecoveryCode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hotp,
  looksLikeTotpCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_COUNT,
  totpCode,
  totpStep,
  verifyRecoveryCode,
  verifyTotp,
} from './totp.ts';

// RFC 6238 appendix B: the SHA-1 secret is the ASCII string "12345678901234567890", and the
// published codes have eight digits (the six-digit code is the last six of them).
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');
const RFC_VECTORS: readonly { seconds: number; code8: string }[] = [
  { seconds: 59, code8: '94287082' },
  { seconds: 1111111109, code8: '07081804' },
  { seconds: 1111111111, code8: '14050471' },
  { seconds: 1234567890, code8: '89005924' },
  { seconds: 2000000000, code8: '69279037' },
  { seconds: 20000000000, code8: '65353130' },
];

describe('HOTP and TOTP vectors', () => {
  it('matches the RFC 4226 appendix D counter vectors', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => assert.equal(hotp(RFC_SECRET, counter), code));
  });

  it('matches the RFC 6238 appendix B SHA-1 vectors, at eight and at six digits', () => {
    for (const { seconds, code8 } of RFC_VECTORS) {
      assert.equal(hotp(RFC_SECRET, totpStep(seconds * 1000), 8), code8, `T=${seconds}`);
      assert.equal(totpCode(RFC_SECRET, seconds * 1000), code8.slice(-6), `T=${seconds} (6 digits)`);
    }
  });
});

describe('base32', () => {
  it('matches the RFC 4648 test vectors (without padding)', () => {
    const vectors: [string, string][] = [
      ['', ''],
      ['f', 'MY'],
      ['fo', 'MZXQ'],
      ['foo', 'MZXW6'],
      ['foob', 'MZXW6YQ'],
      ['fooba', 'MZXW6YTB'],
      ['foobar', 'MZXW6YTBOI'],
    ];
    for (const [plain, encoded] of vectors) {
      assert.equal(base32Encode(Buffer.from(plain, 'ascii')), encoded);
      assert.equal(base32Decode(encoded)?.toString('ascii'), plain);
    }
  });

  it('decodes padded, lower-case and spaced input, and refuses characters outside the alphabet', () => {
    assert.equal(base32Decode('mzxw 6ytb oi======')?.toString('ascii'), 'foobar');
    assert.equal(base32Decode('MZXW6YTB0I'), null); // 0 is not base32
    assert.equal(base32Decode('MZXW6YTB!I'), null);
  });

  it('round-trips random bytes of every length', () => {
    for (let length = 0; length <= 40; length += 1) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + length) & 255));
      assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
    }
    const secret = generateTotpSecret();
    assert.equal(secret.length, 20);
    assert.deepEqual(base32Decode(base32Encode(secret)), secret);
  });
});

describe('verifyTotp', () => {
  const secret = RFC_SECRET;
  const now = 1_700_000_000_000;
  const step = totpStep(now);
  const codeAt = (s: number) => hotp(secret, s);

  it('accepts the current code and reports its step', () => {
    assert.deepEqual(verifyTotp(secret, codeAt(step), now, 0), { ok: true, step });
  });

  it('accepts one step of clock skew either way and no more', () => {
    assert.deepEqual(verifyTotp(secret, codeAt(step - 1), now, 0), { ok: true, step: step - 1 });
    assert.deepEqual(verifyTotp(secret, codeAt(step + 1), now, 0), { ok: true, step: step + 1 });
    assert.equal(verifyTotp(secret, codeAt(step - 2), now, 0).ok, false);
    assert.equal(verifyTotp(secret, codeAt(step + 2), now, 0).ok, false);
  });

  it('refuses a code whose step was already used, and any older one (replay)', () => {
    const first = verifyTotp(secret, codeAt(step), now, 0);
    assert.ok(first.ok);
    // The same code again, even inside its 30 seconds.
    assert.equal(verifyTotp(secret, codeAt(step), now + 5_000, first.step).ok, false);
    // An earlier step's code is refused once a later one was used.
    assert.equal(verifyTotp(secret, codeAt(step - 1), now, first.step).ok, false);
    // The next step's code is fine.
    assert.deepEqual(verifyTotp(secret, codeAt(step + 1), now, first.step), { ok: true, step: step + 1 });
  });

  it('refuses malformed and wrong codes', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 5x']) {
      assert.equal(verifyTotp(secret, bad, now, 0).ok, false, bad);
    }
    const wrong = codeAt(step) === '000000' ? '000001' : '000000';
    assert.equal(verifyTotp(secret, wrong, now, 0).ok, false);
  });

  it('ignores spaces in the code, as authenticator apps group the digits', () => {
    const code = codeAt(step);
    assert.equal(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, now, 0).ok, true);
    assert.equal(looksLikeTotpCode('123 456'), true);
    assert.equal(looksLikeTotpCode('K7MQ-4XH9'), false);
  });

  it('builds an otpauth link an authenticator app understands', () => {
    const uri = new URL(buildOtpauthUri({ issuer: 'redcolumn', account: 'ada@northbridge.example', secret }));
    assert.equal(uri.protocol, 'otpauth:');
    assert.equal(uri.hostname, 'totp');
    assert.equal(decodeURIComponent(uri.pathname), '/redcolumn:ada@northbridge.example');
    assert.equal(uri.searchParams.get('secret'), base32Encode(secret));
    assert.equal(uri.searchParams.get('issuer'), 'redcolumn');
    assert.equal(uri.searchParams.get('digits'), '6');
    assert.equal(uri.searchParams.get('period'), '30');
  });
});

describe('secret encryption at rest', () => {
  const keys = deriveTotpKeys('a-long-enough-server-secret-for-tests');
  const secret = generateTotpSecret();

  it('round-trips and does not store the secret in the clear', () => {
    const stored = encryptTotpSecret(keys, 'user-1', secret);
    assert.ok(stored.startsWith('v1.'));
    assert.ok(!stored.includes(base32Encode(secret)));
    assert.ok(!stored.includes(secret.toString('base64url')));
    assert.deepEqual(decryptTotpSecret(keys, 'user-1', stored), secret);
  });

  it('uses a fresh nonce each time', () => {
    assert.notEqual(encryptTotpSecret(keys, 'user-1', secret), encryptTotpSecret(keys, 'user-1', secret));
  });

  it('does not decrypt under another key, for another user, or after tampering', () => {
    const stored = encryptTotpSecret(keys, 'user-1', secret);
    assert.equal(decryptTotpSecret(deriveTotpKeys('a-different-server-secret-entirely'), 'user-1', stored), null);
    assert.equal(decryptTotpSecret(keys, 'user-2', stored), null);
    const [prefix, body] = stored.split('.') as [string, string];
    const raw = Buffer.from(body, 'base64url');
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    assert.equal(decryptTotpSecret(keys, 'user-1', `${prefix}.${raw.toString('base64url')}`), null);
    assert.equal(decryptTotpSecret(keys, 'user-1', 'v2.abc'), null);
    assert.equal(decryptTotpSecret(keys, 'user-1', ''), null);
  });

  it('derives different keys for the secrets and for the recovery codes, the same every time', () => {
    assert.notDeepEqual(keys.secretKey, keys.recoveryKey);
    assert.deepEqual(deriveTotpKeys('a-long-enough-server-secret-for-tests'), keys);
  });
});

describe('recovery codes', () => {
  const keys = deriveTotpKeys('a-long-enough-server-secret-for-tests');

  it('generates ten distinct codes shaped like XXXX-XXXX with no lookalike characters', () => {
    const codes = generateRecoveryCodes();
    assert.equal(codes.length, RECOVERY_CODE_COUNT);
    assert.equal(new Set(codes).size, RECOVERY_CODE_COUNT);
    for (const code of codes) assert.match(code, /^[A-HJKMNP-Z3-9]{4}-[A-HJKMNP-Z3-9]{4}$/);
    assert.match(generateRecoveryCode(), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  });

  it('is stored salted and keyed, never as the code', () => {
    const code = generateRecoveryCode();
    const first = hashRecoveryCode(keys, code);
    const second = hashRecoveryCode(keys, code);
    assert.notEqual(first, second);
    assert.ok(!first.includes(code.replace('-', '')));
    assert.match(first, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  });

  it('verifies a code however it is typed, and refuses any other', () => {
    const code = 'K7MQ-4XH9';
    const stored = hashRecoveryCode(keys, code);
    assert.equal(verifyRecoveryCode(keys, code, stored), true);
    assert.equal(verifyRecoveryCode(keys, 'k7mq4xh9', stored), true);
    assert.equal(verifyRecoveryCode(keys, ' K7MQ 4XH9 ', stored), true);
    assert.equal(verifyRecoveryCode(keys, 'K7MQ-4XH8', stored), false);
    assert.equal(verifyRecoveryCode(keys, '123456', stored), false);
    assert.equal(verifyRecoveryCode(keys, code, 'not-a-stored-hash'), false);
    // The same text hashed under another server secret does not match.
    assert.equal(verifyRecoveryCode(deriveTotpKeys('another-server-secret-value-here'), code, stored), false);
  });

  it('normalizes only text that could be a code', () => {
    assert.equal(normalizeRecoveryCode('k7mq-4xh9'), 'K7MQ4XH9');
    assert.equal(normalizeRecoveryCode('K7MQ4XH'), null);
    assert.equal(normalizeRecoveryCode('K7MQ-4XH9-ZZ'), null);
    assert.equal(normalizeRecoveryCode('K7MQ_4XH9'), null);
  });
});
