// TOTP (RFC 6238) on top of HOTP (RFC 4226), built on node:crypto alone, plus the secret
// encryption and recovery codes that go with it. Nothing here touches the database.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of the current one that are accepted, for a clock a little out. */
export const TOTP_SKEW_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;
export const RECOVERY_CODE_COUNT = 10;

// ---------------------------------------------------------------------------------------------
// Base32 (RFC 4648, no padding on output; padding, spaces and case are ignored on input)
// ---------------------------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 text. Returns null for a character outside the alphabet. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------------------------------------
// HOTP / TOTP
// ---------------------------------------------------------------------------------------------

/** RFC 4226 HOTP with HMAC-SHA1 and dynamic truncation. */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(timeMs: number, stepSeconds = TOTP_STEP_SECONDS): number {
  return Math.floor(timeMs / 1000 / stepSeconds);
}

export function totpCode(secret: Uint8Array, timeMs: number, digits = TOTP_DIGITS): string {
  return hotp(secret, totpStep(timeMs), digits);
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export type TotpVerification = { ok: true; step: number } | { ok: false };

/**
 * Checks a code against the steps around `nowMs`. A step at or before `lastUsedStep` is refused,
 * so a code that has been accepted once (or an older one) cannot be used again. On success the
 * caller records the returned step as the new last-used step.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
  lastUsedStep: number,
  skewSteps = TOTP_SKEW_STEPS,
): TotpVerification {
  const candidate = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(candidate)) return { ok: false };
  const current = totpStep(nowMs);
  let match: number | null = null;
  // Every step is compared, so how long this takes does not say which one matched.
  for (let step = current - skewSteps; step <= current + skewSteps; step += 1) {
    if (step < 0) continue;
    if (constantTimeEqual(hotp(secret, step), candidate) && step > lastUsedStep) {
      if (match === null || step > match) match = step;
    }
  }
  return match === null ? { ok: false } : { ok: true, step: match };
}

export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** The `otpauth://` link an authenticator app reads, usually from a QR code. */
export function buildOtpauthUri(input: { issuer: string; account: string; secret: Uint8Array }): string {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(input.secret),
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Whether text looks like an authenticator code rather than a recovery code. */
export function looksLikeTotpCode(text: string): boolean {
  return /^\d{6}$/.test(text.replace(/\s/g, ''));
}

// ---------------------------------------------------------------------------------------------
// Keys and encryption at rest
// ---------------------------------------------------------------------------------------------

export interface TotpKeys {
  /** AES-256 key for the TOTP secrets. */
  secretKey: Buffer;
  /** HMAC key for recovery codes, so a copy of the database alone cannot confirm a guess. */
  recoveryKey: Buffer;
}

/** Derives the two keys from one configured secret with HKDF-SHA256. */
export function deriveTotpKeys(secret: string): TotpKeys {
  const salt = Buffer.from('redcolumn-totp-v1', 'utf8');
  const derive = (info: string) =>
    Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), salt, Buffer.from(info, 'utf8'), 32));
  return { secretKey: derive('totp-secret-aes-256-gcm'), recoveryKey: derive('totp-recovery-code-hmac') };
}

const SECRET_PREFIX = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function secretAad(userId: string): Buffer {
  return Buffer.from(`rc-totp-secret-v1\0${userId}`, 'utf8');
}

/** AES-256-GCM, bound to the user so a ciphertext copied onto another row does not decrypt. */
export function encryptTotpSecret(keys: TotpKeys, userId: string, secret: Uint8Array): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keys.secretKey, iv);
  cipher.setAAD(secretAad(userId));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SECRET_PREFIX}.${Buffer.concat([iv, tag, ciphertext]).toString('base64url')}`;
}

/** Returns null for anything that does not decrypt: tampered, wrong key, wrong user. */
export function decryptTotpSecret(keys: TotpKeys, userId: string, stored: string): Buffer | null {
  const [prefix, body] = stored.split('.');
  if (prefix !== SECRET_PREFIX || !body) return null;
  const raw = Buffer.from(body, 'base64url');
  if (raw.length <= IV_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keys.secretKey, raw.subarray(0, IV_BYTES));
    decipher.setAAD(secretAad(userId));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------------------------

// No 0/O, 1/I/L or 2/Z lookalikes: people copy these off paper.
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ3456789';
const RECOVERY_CODE_LENGTH = 8;

/** One code, like `K7MQ-4XH9`. Each character is drawn without modulo bias. */
export function generateRecoveryCode(): string {
  let chars = '';
  while (chars.length < RECOVERY_CODE_LENGTH) {
    for (const byte of randomBytes(16)) {
      // 30 symbols: accept bytes below the largest multiple of 30 that fits in a byte.
      if (byte < 240 && chars.length < RECOVERY_CODE_LENGTH) chars += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
    }
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(generateRecoveryCode());
  return [...codes];
}

/** Case, dashes and spaces are not part of a code. Returns null for text that cannot be one. */
export function normalizeRecoveryCode(text: string): string | null {
  const clean = text.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{8}$/.test(clean) ? clean : null;
}

/** `salt:mac`, where mac is HMAC-SHA256 keyed from the server secret over the salt and code. */
export function hashRecoveryCode(keys: TotpKeys, code: string, salt: Buffer = randomBytes(16)): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) throw new Error('Not a recovery code');
  const mac = createHmac('sha256', keys.recoveryKey).update(salt).update(normalized, 'utf8').digest('hex');
  return `${salt.toString('hex')}:${mac}`;
}

export function verifyRecoveryCode(keys: TotpKeys, code: string, stored: string): boolean {
  const normalized = normalizeRecoveryCode(code);
  const [saltHex, mac] = stored.split(':');
  if (!normalized || !saltHex || !mac) return false;
  const expected = hashRecoveryCode(keys, normalized, Buffer.from(saltHex, 'hex'));
  return constantTimeEqual(expected, stored);
}
