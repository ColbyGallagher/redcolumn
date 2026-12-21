import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { ecdsaToDer } from './der';

/**
 * Digital IDs the operating system keeps: the macOS Keychain (which also reaches smart cards through
 * CryptoTokenKit) and the Windows certificate store (Cert:\CurrentUser\My, smart cards included).
 * They sign the way a card does (token.ts): the page builds the CMS and sends the signed attributes,
 * the hash is made here, and the store signs it. The private key never leaves the store, and the
 * page only sees an opaque reference (a certificate's SHA-1, which it cannot use for anything
 * else). The system may ask the person to allow the use of the key, or for a card's PIN, in its own
 * window; nothing here takes a password.
 *
 * macOS lists with `security` and signs with keychain-sign (native/keychain-sign.swift, built into
 * the app). Windows uses Windows PowerShell and .NET, which come with Windows.
 */

export type StoreKind = 'keychain' | 'windows';
export type StoreHash = 'SHA-256' | 'SHA-384' | 'SHA-512';

export interface StoreCertificate {
  /** The certificate's SHA-1 (lowercase hex): how the store names it. */
  sha1: string;
  /** The name the store shows, or the certificate's subject. */
  label: string;
  certificate: Uint8Array;
  /** The issuing CAs the store holds for it, nearest first. */
  others: Uint8Array[];
}

/** A finished program: its exit code and what it wrote. */
export interface RunResult {
  code: number;
  stdout: Buffer;
}
export type Runner = (command: string, args: string[], options?: { input?: Uint8Array; env?: Record<string, string> }) => Promise<RunResult>;

/**
 * Longest a store program may run: listing is quick, signing waits for the person to allow it or
 * type a card's PIN in the system's window. The card service gives up on a call sooner
 * (token-ipc.ts); this only makes sure the program does not outlive it.
 */
const RUN_LIMIT_MS = 200_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
/** More certificates than any person has; none longer than a certificate with a large key and many extensions. */
const MAX_CERTIFICATES = 2000;
const MAX_CERTIFICATE_BYTES = 64 * 1024;
/** Base64 is 4 characters for 3 bytes: a line or block longer than this cannot hold a certificate. */
const MAX_CERTIFICATE_CHARS = Math.ceil((MAX_CERTIFICATE_BYTES * 4) / 3) + 16;
/** The longest label shown for an ID. */
const MAX_LABEL = 200;
/** The longest signature taken back: an RSA-8192 signature is 1024 bytes. */
const MAX_SIGNATURE = 1024;

/** A name from the system, for showing: no control or direction-changing characters, not longer than MAX_LABEL. */
export function cleanLabel(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    // C0 and C1 controls, line and paragraph separators, and the bidirectional overrides and isolates.
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) continue;
    out += ch;
  }
  return out.trim().slice(0, MAX_LABEL);
}

/**
 * Runs a program with an argument array (never a shell, never a command string). It stops the
 * program after RUN_LIMIT_MS and fails, without a partial answer, if it writes more than MAX_OUTPUT.
 */
export const spawnRunner: Runner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, timeout: RUN_LIMIT_MS, env: options.env ? { ...process.env, ...options.env } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let tooMuch = false;
    child.stdout.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_OUTPUT) {
        tooMuch = true;
        child.kill();
      } else if (!tooMuch) chunks.push(c);
    });
    // stderr is never read or kept (it could name a key or a certificate): what happened is told by the exit code.
    child.stderr.resume();
    // A program that exits without reading its input closes the pipe: that is not a failure of ours.
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => (tooMuch ? reject(new Error('The system’s store answered with more than expected.')) : resolve({ code: code ?? -1, stdout: Buffer.concat(chunks) })));
    child.stdin.end(options.input ? Buffer.from(options.input) : undefined);
  });

/** Windows PowerShell by its full path, so no other program of that name found through PATH or the working folder is run. */
export function windowsPowerShell(env: Record<string, string | undefined> = process.env): string {
  const root = env.SystemRoot ?? env.windir;
  if (!root || !/^[A-Za-z]:\\[A-Za-z0-9 _.()\\-]*$/.test(root)) return 'powershell.exe';
  return `${root.replace(/\\+$/, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

// Not for trust: `security find-identity` names each identity by its certificate's SHA-1, so this is only how a
// certificate is matched to that listing. Trust uses the SHA-256 fingerprint (web app, digitalIds.ts).
const sha1Of = (der: Uint8Array) => createHash('sha1').update(der).digest('hex');

/**
 * The identities in `security find-identity` output: `  1) <SHA-1> "<name>"`, with a reason after
 * it when the system does not trust the certificate (`(CSSMERR_TP_NOT_TRUSTED)`). Each identity is
 * listed again under "Valid identities only"; it is kept once.
 */
export function parseFindIdentity(text: string): { sha1: string; name: string }[] {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 1024) continue;
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"(?:\s+\([A-Z_]+\))?\s*$/.exec(line);
    if (m && !out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), cleanLabel(m[2]!));
    if (out.size >= MAX_CERTIFICATES) break;
  }
  return [...out].map(([sha1, name]) => ({ sha1, name }));
}

/** The certificates in PEM text (`security find-certificate -a -p`), as DER. */
export function pemCertificates(text: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const m of text.matchAll(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g)) {
    // Too long to be a certificate (with its line breaks allowed for): skipped before it is decoded.
    if (m[1]!.length > MAX_CERTIFICATE_CHARS + 2048) continue;
    const der = new Uint8Array(Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64'));
    if (der.length > 0 && der.length <= MAX_CERTIFICATE_BYTES) out.push(der);
    if (out.length >= MAX_CERTIFICATES) break;
  }
  return out;
}

/** The Windows listing (WINDOWS_LIST): `K <base64>` for a certificate with a private key, `C <base64>` for a CA. */
export function parseWindowsListing(text: string): { keys: Uint8Array[]; pool: Uint8Array[] } {
  const keys: Uint8Array[] = [];
  const pool: Uint8Array[] = [];
  for (const line of text.split(/\r?\n/)) {
    // A line longer than any certificate is not looked at.
    if (line.length > MAX_CERTIFICATE_CHARS) continue;
    const m = /^([KC]) ([A-Za-z0-9+/]+={0,2})\s*$/.exec(line);
    if (m) (m[1] === 'K' ? keys : pool).push(new Uint8Array(Buffer.from(m[2]!, 'base64')));
    if (keys.length + pool.length >= MAX_CERTIFICATES) break;
  }
  return { keys, pool };
}

/** The issuers of `leaf` found in `pool`, nearest first, up to a self-signed root or a missing link. */
export function issuersOf(leaf: Uint8Array, pool: readonly Uint8Array[]): Uint8Array[] {
  const parsed: { der: Uint8Array; cert: X509Certificate }[] = [];
  for (const der of pool.slice(0, MAX_CERTIFICATES)) {
    try {
      parsed.push({ der, cert: new X509Certificate(der) });
    } catch {
      // Not a certificate Node can read: not part of the chain.
    }
  }
  const out: Uint8Array[] = [];
  let at = new X509Certificate(leaf);
  const seen = new Set([sha1Of(leaf)]);
  for (let depth = 0; depth < 10; depth++) {
    if (at.checkIssued(at)) break;
    const current = at;
    const next = parsed.find((p) => !seen.has(sha1Of(p.der)) && current.checkIssued(p.cert) && current.verify(p.cert.publicKey));
    if (!next) break;
    seen.add(sha1Of(next.der));
    out.push(next.der);
    at = next.cert;
  }
  return out;
}

/** Extended key usages that never sign documents: a code signing or TLS server certificate is not a Digital ID. */
const DOCUMENT_USAGES = new Set([
  '2.5.29.37.0', // any
  '1.3.6.1.5.5.7.3.2', // client authentication (smart card logon certificates sign documents too)
  '1.3.6.1.5.5.7.3.4', // email protection (S/MIME, the usual for personal signing certificates)
  '1.3.6.1.4.1.311.10.3.12', // Microsoft document signing
  '1.2.840.113583.1.1.5', // Adobe authentic documents trust
  '1.3.6.1.4.1.311.20.2.2', // smart card logon
]);

/** Could sign a document: no extended key usage (any use), or one of the document usages above. */
export function signsDocuments(der: Uint8Array): boolean {
  try {
    const cert = new X509Certificate(der);
    if (cert.ca) return false;
    const usages = (cert as X509Certificate & { extKeyUsage?: string[] }).extKeyUsage ?? cert.keyUsage;
    return !usages || usages.length === 0 || usages.some((u) => DOCUMENT_USAGES.has(u));
  } catch {
    return false;
  }
}

/** The certificate's subject common name, for a label. */
function commonName(der: Uint8Array): string {
  try {
    const subject = new X509Certificate(der).subject;
    return /(?:^|\n)CN=([^\n]*)/.exec(subject)?.[1] ?? subject.split('\n')[0] ?? '';
  } catch {
    return '';
  }
}

/** Lists Cert:\CurrentUser\My's certificates with a private key, then the CAs that may complete their chains. */
export const WINDOWS_LIST = `$ErrorActionPreference = 'Stop'
foreach ($c in Get-ChildItem -LiteralPath 'Cert:\\CurrentUser\\My') { if ($c.HasPrivateKey) { 'K ' + [Convert]::ToBase64String($c.RawData) } }
foreach ($s in 'Cert:\\CurrentUser\\CA', 'Cert:\\LocalMachine\\CA') { foreach ($c in Get-ChildItem -LiteralPath $s) { 'C ' + [Convert]::ToBase64String($c.RawData) } }
`;

/**
 * Signs a hash with the key of the certificate RC_SIGN names ("<thumbprint> <SHA256|SHA384|SHA512>
 * <hash in base64>"): RSA PKCS #1 v1.5 or ECDSA (r‖s), through .NET's RSACertificateExtensions and
 * ECDsaCertificateExtensions, so the key stays in its CSP / KSP (or on its smart card).
 * Exit codes as keychain-sign's: 2 no such certificate, 3 cancelled, 4 key type not supported.
 */
export const WINDOWS_SIGN = `$ErrorActionPreference = 'Stop'
$a = "$env:RC_SIGN" -split ' '
if ($a.Count -ne 3 -or $a[0] -cnotmatch '^[0-9A-F]{40}$' -or $a[1] -cnotmatch '^SHA(256|384|512)$') { exit 64 }
$c = Get-ChildItem -LiteralPath 'Cert:\\CurrentUser\\My' | Where-Object { $_.Thumbprint -eq $a[0] } | Select-Object -First 1
if (-not $c -or -not $c.HasPrivateKey) { exit 2 }
$d = [Convert]::FromBase64String($a[2])
$h = New-Object System.Security.Cryptography.HashAlgorithmName($a[1])
try {
  $k = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($c)
  if ($k) { [Console]::Out.Write('RSA ' + [Convert]::ToBase64String($k.SignHash($d, $h, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1))); exit 0 }
  $k = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($c)
  if ($k) { [Console]::Out.Write('EC ' + [Convert]::ToBase64String($k.SignHash($d))); exit 0 }
  exit 4
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  # ERROR_CANCELLED, SCARD_W_CANCELLED_BY_USER
  if ($e.HResult -eq -2147023673 -or $e.HResult -eq -2146434962) { exit 3 }
  [Console]::Error.Write($e.Message)
  exit 1
}
`;

/** PowerShell's -EncodedCommand: the script as UTF-16LE, in base64. */
export const encodePowerShell = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const powershell = (script: string) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)];

/** What WINDOWS_SIGN writes: `RSA <base64>` (PKCS #1 v1.5) or `EC <base64>` (r‖s, turned into DER here). */
export function parseWindowsSignature(stdout: string): Uint8Array {
  // 1024 bytes of signature are 1368 characters of base64.
  const m = stdout.length > 2048 ? null : /^(RSA|EC) ([A-Za-z0-9+/]+={0,2})\s*$/.exec(stdout);
  if (!m) throw new Error('The Windows certificate store did not sign.');
  const raw = Buffer.from(m[2]!, 'base64');
  if (raw.length === 0 || raw.length > MAX_SIGNATURE) throw new Error('The Windows certificate store did not sign.');
  if (m[1] === 'RSA') return new Uint8Array(raw);
  try {
    return new Uint8Array(ecdsaToDer(raw));
  } catch {
    throw new Error('The Windows certificate store did not sign.');
  }
}

/** The store a key reference from the page (token.ts's `ref`) names, or null for a card's key or anything else. */
export function storeOfRef(ref: unknown): StoreKind | null {
  if (typeof ref !== 'string' || ref.length > 1024) return null;
  try {
    const m = (JSON.parse(ref) as { m?: unknown } | null)?.m;
    return m === 'os:keychain' ? 'keychain' : m === 'os:windows' ? 'windows' : null;
  } catch {
    return null;
  }
}

const DIGEST_LENGTH: Record<StoreHash, number> = {'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 };

/** A store program's exit code in words a person can act on (0 is success). */
function explainExit(kind: StoreKind, code: number): Error {
  const where = kind === 'keychain' ? 'the Keychain' : 'the Windows certificate store';
  if (code === 2) return new Error(`This Digital ID is no longer in ${where}.`);
  if (code === 3) return new Error('Signing was cancelled.');
  if (code === 4) return new Error('The Digital ID’s key is neither RSA nor ECDSA.');
  return new Error(`${where[0]!.toUpperCase()}${where.slice(1)} did not sign (code ${code}).`);
}

export interface OsStoreOptions {
  /** `process.platform`; another value turns the store off. */
  platform: string;
  run?: Runner;
  /** The keychain-sign program (macOS). Without it, Keychain IDs are listed but cannot sign. */
  helper?: string | null;
  /** A keychain file to use instead of the person's keychains (tests: a temporary keychain). */
  keychain?: string;
}

export class OsStore {
  readonly kind: StoreKind | null;
  private readonly run: Runner;
  private readonly helper: string | null;
  private readonly keychain: string | undefined;

  constructor(options: OsStoreOptions) {
    this.kind = options.platform === 'darwin' ? 'keychain' : options.platform === 'win32' ? 'windows' : null;
    this.run = options.run ?? spawnRunner;
    this.helper = options.helper ?? null;
    this.keychain = options.keychain;
  }

  /** The store's name, for problems (an English product name, as card drivers' are). */
  get name(): string {
    return this.kind === 'keychain' ? 'macOS Keychain' : 'Windows certificate store';
  }

  /** The IDs the store can sign with: certificates with a private key that may sign documents. */
  async certificates(): Promise<StoreCertificate[]> {
    if (this.kind === 'keychain') return this.keychainCertificates();
    if (this.kind === 'windows') return this.windowsCertificates();
    return [];
  }

  private async keychainCertificates(): Promise<StoreCertificate[]> {
    const where = this.keychain ? [this.keychain] : [];
    const identities = await this.run('/usr/bin/security', ['find-identity', ...where]);
    if (identities.code !== 0) throw new Error('The Keychain could not be read.');
    const listed = parseFindIdentity(identities.stdout.toString('utf8'));
    if (!listed.length) return [];
    const certs = await this.run('/usr/bin/security', ['find-certificate', '-a', '-p', ...where]);
    if (certs.code !== 0) throw new Error('The Keychain could not be read.');
    const all = pemCertificates(certs.stdout.toString('utf8'));
    const bySha1 = new Map(all.map((der) => [sha1Of(der), der]));
    const out: StoreCertificate[] = [];
    for (const { sha1, name } of listed) {
      const der = bySha1.get(sha1);
      if (!der || !signsDocuments(der)) continue;
      out.push({ sha1, label: name || cleanLabel(commonName(der)), certificate: der, others: issuersOf(der, all) });
    }
    return out;
  }

  private async windowsCertificates(): Promise<StoreCertificate[]> {
    const listing = await this.run(windowsPowerShell(), powershell(WINDOWS_LIST));
    if (listing.code !== 0) throw new Error('The Windows certificate store could not be read.');
    const { keys, pool } = parseWindowsListing(listing.stdout.toString('utf8'));
    return keys.filter(signsDocuments).map((der) => ({ sha1: sha1Of(der), label: cleanLabel(commonName(der)), certificate: der, others: issuersOf(der, [...pool, ...keys]) }));
  }

  /** Signs `digest` (already hashed with `hash`) with the key of the certificate `sha1` names. */
  async sign(sha1: string, hash: StoreHash, digest: Uint8Array): Promise<Uint8Array> {
    // `sha1` and `hash` come from the page through two processes: only these exact forms reach a program.
    if (typeof sha1 !== 'string' || !/^[0-9a-f]{40}$/.test(sha1)) throw new Error('That Digital ID is not on this computer.');
    if (typeof hash !== 'string' || !Object.hasOwn(DIGEST_LENGTH, hash)) throw new Error('That is not something to sign.');
    if (!(digest instanceof Uint8Array) || digest.byteLength !== DIGEST_LENGTH[hash]) throw new Error('That is not something to sign.');
    if (this.kind === 'keychain') {
      if (!this.helper) throw new Error('This copy of the app cannot sign with Keychain IDs.');
      const r = await this.run(this.helper, [sha1, hash, ...(this.keychain ? [this.keychain] : [])], { input: digest });
      if (r.code !== 0) throw explainExit('keychain', r.code);
      if (!r.stdout.length || r.stdout.length > MAX_SIGNATURE) throw explainExit('keychain', -1);
      return new Uint8Array(r.stdout);
    }
    if (this.kind === 'windows') {
      const env = { RC_SIGN: `${sha1.toUpperCase()} ${hash.replace('-', '')} ${Buffer.from(digest).toString('base64')}` };
      const r = await this.run(windowsPowerShell(), powershell(WINDOWS_SIGN), { env });
      if (r.code !== 0) throw explainExit('windows', r.code);
      return parseWindowsSignature(r.stdout.toString('utf8'));
    }
    throw new Error('That Digital ID is not on this computer.');
  }
}
