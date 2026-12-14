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

export const spawnRunner: Runner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, timeout: RUN_LIMIT_MS, env: options.env ? { ...process.env, ...options.env } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_OUTPUT) child.kill();
      else chunks.push(c);
    });
    // stderr is for the log only: what happened is told by the exit code.
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks) }));
    child.stdin.end(options.input ? Buffer.from(options.input) : undefined);
  });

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
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"(?:\s+\([A-Z_]+\))?\s*$/.exec(line);
    if (m && !out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), m[2]!);
  }
  return [...out].map(([sha1, name]) => ({ sha1, name }));
}

/** The certificates in PEM text (`security find-certificate -a -p`), as DER. */
export function pemCertificates(text: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const m of text.matchAll(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+?)-----END CERTIFICATE-----/g)) out.push(new Uint8Array(Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64')));
  return out;
}

/** The Windows listing (WINDOWS_LIST): `K <base64>` for a certificate with a private key, `C <base64>` for a CA. */
export function parseWindowsListing(text: string): { keys: Uint8Array[]; pool: Uint8Array[] } {
  const keys: Uint8Array[] = [];
  const pool: Uint8Array[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([KC]) ([A-Za-z0-9+/]+={0,2})\s*$/.exec(line);
    if (m) (m[1] === 'K' ? keys : pool).push(new Uint8Array(Buffer.from(m[2]!, 'base64')));
  }
  return { keys, pool };
}

/** The issuers of `leaf` found in `pool`, nearest first, up to a self-signed root or a missing link. */
export function issuersOf(leaf: Uint8Array, pool: readonly Uint8Array[]): Uint8Array[] {
  const parsed: { der: Uint8Array; cert: X509Certificate }[] = [];
  for (const der of pool) {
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
  const m = /^(RSA|EC) ([A-Za-z0-9+/]+={0,2})\s*$/.exec(stdout);
  if (!m) throw new Error('The Windows certificate store did not sign.');
  const raw = Buffer.from(m[2]!, 'base64');
  if (m[1] === 'RSA') return new Uint8Array(raw);
  if (raw.length === 0 || raw.length % 2) throw new Error('The Windows certificate store did not sign.');
  return new Uint8Array(ecdsaToDer(raw));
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

const DIGEST_LENGTH: Record<StoreHash, number> ={ 'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 };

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
      out.push({ sha1, label: name || commonName(der), certificate: der, others: issuersOf(der, all) });
    }
    return out;
  }

  private async windowsCertificates(): Promise<StoreCertificate[]> {
    const listing = await this.run('powershell.exe', powershell(WINDOWS_LIST));
    if (listing.code !== 0) throw new Error('The Windows certificate store could not be read.');
    const { keys, pool } = parseWindowsListing(listing.stdout.toString('utf8'));
    return keys.filter(signsDocuments).map((der) => ({ sha1: sha1Of(der), label: commonName(der), certificate: der, others: issuersOf(der, [...pool, ...keys]) }));
  }

  /** Signs `digest` (already hashed with `hash`) with the key of the certificate `sha1` names. */
  async sign(sha1: string, hash: StoreHash, digest: Uint8Array): Promise<Uint8Array> {
    if (!/^[0-9a-f]{40}$/.test(sha1)) throw new Error('That Digital ID is not on this computer.');
    if (digest.byteLength !== DIGEST_LENGTH[hash]) throw new Error('That is not something to sign.');
    if (this.kind === 'keychain') {
      if (!this.helper) throw new Error('This copy of the app cannot sign with Keychain IDs.');
      const r = await this.run(this.helper, [sha1, hash, ...(this.keychain ? [this.keychain] : [])], { input: digest });
      if (r.code !== 0 || !r.stdout.length) throw explainExit('keychain', r.code);
      return new Uint8Array(r.stdout);
    }
    if (this.kind === 'windows') {
      const env = { RC_SIGN: `${sha1.toUpperCase()} ${hash.replace('-', '')} ${Buffer.from(digest).toString('base64')}` };
      const r = await this.run('powershell.exe', powershell(WINDOWS_SIGN), { env });
      if (r.code !== 0) throw explainExit('windows', r.code);
      return parseWindowsSignature(r.stdout.toString('utf8'));
    }
    throw new Error('That Digital ID is not on this computer.');
  }
}
