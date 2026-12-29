/**
 * The key and self-signed certificate of a workspace hosted on this computer, and the pin that
 * identifies it. Node cannot create certificates, so the DER is written here. It only builds bytes:
 * certificates are read by node:crypto. No error carries key material.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { isIPv4 } from 'node:net';

const DAY = 24 * 60 * 60 * 1000;
const VALID_DAYS = 397;
/** How far the start is set back, so a computer whose clock is behind still accepts it. */
const BACKDATE = DAY;
const REISSUE_WITHIN = 30 * DAY;

// ---- DER ----

/** One DER value: the tag, the length in its shortest form, then the contents. */
export function derValue(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length: number[] = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) length.unshift(n % 256);
  const head = body.length < 0x80 ? [tag, body.length] : [tag, 0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from(head), body]);
}

/** A DER INTEGER for an unsigned big-endian value. */
export function derInteger(value: Buffer): Buffer {
  let i = 0;
  while (i < value.length - 1 && value[i] === 0) i++;
  const v = value.length ? value.subarray(i) : Buffer.from([0]);
  return derValue(0x02, ...(v[0]! & 0x80 ? [Buffer.from([0]), v] : [v]));
}

const sequence = (...parts: Buffer[]) => derValue(0x30, ...parts);
const oid = (hex: string) => derValue(0x06, Buffer.from(hex, 'hex'));
const TRUE = derValue(0x01, Buffer.from([0xff]));

/** RFC 5280: UTCTime up to 2049, GeneralizedTime from 2050. Whole seconds, UTC. */
function derTime(time: number): Buffer {
  const date = new Date(time);
  const year = date.getUTCFullYear();
  if (!(year >= 1950 && year <= 9999)) throw new Error('The clock is outside the dates a certificate can hold.');
  const digits = date.toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z';
  return year < 2050 ? derValue(0x17, Buffer.from(digits.slice(2))) : derValue(0x18, Buffer.from(digits));
}

/** An Extension. `critical` is left out when false, as DER requires of a default. */
function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), ...(critical ? [TRUE] : []), derValue(0x04, value));
}

// ---- Input ----

/** Underscores are not in the DNS rules, but Windows computer names have them and Chromium connects to them. */
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * Whether a certificate can hold this name. issueCertificate and needsReissue throw for any other, so
 * leave those out first: a computer's name can be one.
 */
export function isHostName(name: string): boolean {
  // Checked before lower-casing, which turns some non-ASCII letters into ASCII ones.
  if (!/^[A-Za-z0-9._-]{1,253}$/.test(name)) return false;
  const labels = name.toLowerCase().split('.');
  // In a URL, a name ending in a number (also a hexadecimal one) is read as an IPv4 address.
  return labels.every((l) => LABEL.test(l)) && !/^(\d+|0x[0-9a-f]*)$/.test(labels.at(-1)!);
}

/** The names (lower case) and addresses without repeats. Throws for anything else than these. */
function checkHosts(names: readonly string[], addresses: readonly string[]): { names: string[]; addresses: string[] } {
  const lower = names.map((name) => {
    if (!isHostName(name)) throw new Error(`Not a host name: ${JSON.stringify(name.slice(0, 80))}`);
    return name.toLowerCase();
  });
  for (const address of addresses)
    if (!isIPv4(address)) throw new Error(`Not an IPv4 address: ${JSON.stringify(address.slice(0, 80))}`);
  if (!lower.length && !addresses.length) throw new Error('A certificate needs a host name or an address.');
  return { names: [...new Set(lower)], addresses: [...new Set(addresses)] };
}

/** The key must be a P-256 private key. */
function privateKeyOf(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The parser's own message is dropped: nothing about the input belongs in an error.
  }
  if (key?.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('The host key is not a P-256 private key.');
  return key;
}

function parse(certificate: string | Uint8Array): X509Certificate {
  try {
    return new X509Certificate(certificate);
  } catch {
    throw new Error('That is not an X.509 certificate.');
  }
}

// ---- Key, certificate, pin ----

/** A new P-256 private key, as PKCS#8 PEM. It is a secret; the public key is part of it. */
export function createHostKey(): string {
  return generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
}

export interface CertificateRequest {
  /** From createHostKey. */
  privateKey: string;
  /** DNS names. */
  names: readonly string[];
  /** IPv4 addresses. */
  addresses: readonly string[];
  now: Date;
  /** Unsigned big-endian, not zero. Random when left out. */
  serial?: Buffer;
}

/**
 * A self-signed X.509 v3 server certificate, as PEM. Valid for 397 days from a day before `now`.
 * Clients trust it by its pin only. It is not a CA, and passing it as `ca` to node:tls works in Node
 * but not in Electron, whose BoringSSL refuses it without `allowPartialTrustChain`.
 */
export function issueCertificate(request: CertificateRequest): string {
  const key = privateKeyOf(request.privateKey);
  const { names, addresses } = checkHosts(request.names, request.addresses);
  const serial = derInteger(request.serial ?? randomBytes(16));
  // RFC 5280 allows 20 octets of contents; zero is not positive.
  if (serial.length > 22 || serial.equals(derInteger(Buffer.alloc(1)))) throw new Error('That is not a certificate serial number.');

  const algorithm = sequence(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
  const subject = sequence(derValue(0x31, sequence(oid('550403'), derValue(0x0c, Buffer.from('redcolumn host'))))); // CN
  const start = request.now.getTime() - BACKDATE;
  const alternatives = [
    ...names.map((name) => derValue(0x82, Buffer.from(name, 'ascii'))),
    ...addresses.map((address) => derValue(0x87, Buffer.from(address.split('.').map(Number)))),
  ];
  const extensions = sequence(
    extension('551d13', true, sequence()), // basicConstraints: not a CA
    extension('551d0f', true, derValue(0x03, Buffer.from([7, 0x80]))), // keyUsage: digitalSignature
    extension('551d25', false, sequence(oid('2b06010505070301'))), // extendedKeyUsage: serverAuth
    extension('551d11', false, sequence(...alternatives)), // subjectAltName
  );
  const tbs = sequence(
    derValue(0xa0, derInteger(Buffer.from([2]))), // version 3
    serial,
    algorithm,
    subject, // issuer: itself
    sequence(derTime(start), derTime(start + VALID_DAYS * DAY)),
    subject,
    createPublicKey(key).export({ type: 'spki', format: 'der' }),
    derValue(0xa3, extensions),
  );
  const signature = derValue(0x03, Buffer.from([0]), sign('sha256', tbs, key));
  return new X509Certificate(sequence(tbs, algorithm, signature)).toString();
}

/**
 * base64url SHA-256 of the certificate's SubjectPublicKeyInfo (43 characters): the pin, and the
 * host's permanent identity. Takes PEM or DER. Says nothing about whether the certificate is valid.
 * Throws for a certificate it cannot read, which a server can send on purpose.
 */
export function spkiPin(certificate: string | Uint8Array): string {
  const cert = parse(certificate);
  let spki: Buffer;
  try {
    // Reads the key only now, and throws for one that is damaged or of an unknown kind.
    spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  } catch {
    throw new Error('The public key in that certificate cannot be read.');
  }
  return createHash('sha256').update(spki).digest('base64url');
}

/**
 * Whether to issue a new certificate: it cannot be read, its key is not the one with this pin, fewer
 * than 30 days are left, it has not started yet (the clock moved back), or the names and addresses are
 * no longer the ones in it.
 */
export function needsReissue(certificate: string | Uint8Array, pin: string, names: readonly string[], addresses: readonly string[], now: Date): boolean {
  const hosts = checkHosts(names, addresses);
  const time = now.getTime();
  if (Number.isNaN(time)) throw new Error('The clock value is not a date.');
  let cert: X509Certificate;
  try {
    if (spkiPin(certificate) !== pin) return true;
    cert = parse(certificate);
  } catch {
    return true;
  }
  if (cert.validToDate.getTime() - time < REISSUE_WITHIN || cert.validFromDate.getTime() > time) return true;
  const wanted = [...hosts.names.map((n) => `DNS:${n}`), ...hosts.addresses.map((a) => `IP Address:${a}`)];
  const held = cert.subjectAltName?.split(', ') ?? [];
  return wanted.sort().join() !== held.sort().join();
}
