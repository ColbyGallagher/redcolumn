import { spawn, type ChildProcess } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { ecdsaToDer } from './der';
import { CALL_TIMEOUT_MS } from './token-ipc';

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
export interface RunOptions {
  input?: Uint8Array;
  env?: Record<string, string>;
  /** Stop the program (and what it started) after this long; the default is the signing limit. */
  timeoutMs?: number;
}
export type Runner = (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;

/**
 * Longest a store program may run: listing is quick, signing waits for the person to allow it or
 * type a card's PIN in the system's window. The card service's client gives up on a call at
 * CALL_TIMEOUT_MS (token-ipc.ts) and then stops the whole card service: these are shorter, so the
 * program is stopped by us first and is never left running after the service is gone.
 */
const CLIENT_MARGIN_MS = 10_000;
export const LIST_LIMIT_MS = CALL_TIMEOUT_MS.certificates - CLIENT_MARGIN_MS;
export const SIGN_LIMIT_MS = CALL_TIMEOUT_MS.sign - CLIENT_MARGIN_MS;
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
 * A failure of a store program in words that are safe to show: never the program's path, its
 * arguments or what it wrote. OsStore passes these on and replaces any other error from a runner.
 */
export class StoreRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRunError';
  }
}

/** Windows' own folder when SystemRoot and windir are missing or are not a plain absolute path. */
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows';

/** Windows' folder, from SystemRoot or windir when that is a plain absolute path without a `..`; otherwise C:\Windows. */
export function windowsRoot(env: Record<string, string | undefined> = process.env): string {
  const root = env.SystemRoot ?? env.windir;
  // A drive and at least one folder, each name plain and separated by one backslash (a bare drive would make "C:", which is relative).
  if (!root || !/^[A-Za-z]:(?:\\[A-Za-z0-9 _.()-]+)+\\*$/.test(root)) return DEFAULT_WINDOWS_ROOT;
  // A folder name of only dots and spaces is "." or ".." (Windows ignores trailing dots and spaces): it would leave Windows' folder.
  if (root.split(/[\\/]/).some((part) => /^[. ]+$/.test(part))) return DEFAULT_WINDOWS_ROOT;
  return root.replace(/\\+$/, '');
}

/** Windows PowerShell by its full path, so no other program of that name found through PATH or the working folder is run. */
export function windowsPowerShell(env: Record<string, string | undefined> = process.env): string {
  return `${windowsRoot(env)}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** The command that stops a process and everything it started on Windows (taskkill, by its full path). */
export function windowsKillTree(pid: number, env: Record<string, string | undefined> = process.env): { command: string; args: string[] } {
  return { command: `${windowsRoot(env)}\\System32\\taskkill.exe`, args: ['/T', '/F', '/PID', String(Math.trunc(pid))] };
}

/** Stops a program for good: SIGKILL, and on Windows (where that reaches only the one process) its children too. */
function killProgram(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const killItself = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  // On Windows taskkill goes first, while the program is still there to name: once it is killed its children are
  // no longer found through it. Where taskkill cannot be run or fails, the program itself is killed.
  if (process.platform === 'win32' && child.pid !== undefined && Number.isSafeInteger(child.pid) && child.pid > 0) {
    const { command, args } = windowsKillTree(child.pid);
    try {
      const tree = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' });
      tree.on('error', killItself);
      tree.on('close', (code) => {
        if (code !== 0) killItself();
      });
      return;
    } catch {
      // Falls through to killing the program itself.
    }
  }
  killItself();
}

/**
 * Runs a program with an argument array (never a shell, never a command string). It stops the
 * program (SIGKILL, and its children on Windows) after `timeoutMs`, and fails, without a partial
 * answer, if it writes more than MAX_OUTPUT. A failure says what happened, never which program.
 */
export const spawnRunner: Runner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
      // Nothing more is wanted from the program: what it wrote is let go.
      chunks = [];
    };
    const notStarted = () => new StoreRunError('The system’s store program could not be started.');
    let child: ChildProcess;
    try {
      child = spawn(command, args, { shell: false, windowsHide: true, killSignal: 'SIGKILL', env: options.env ? { ...process.env, ...options.env } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      reject(notStarted());
      return;
    }
    timer = setTimeout(() => {
      killProgram(child);
      settle(() => reject(new StoreRunError('The system’s store did not answer in time.')));
    }, options.timeoutMs ?? SIGN_LIMIT_MS);
    let chunks: Buffer[] = [];
    let size = 0;
    let tooMuch = false;
    child.stdout!.on('data', (c: Buffer) => {
      if (settled || tooMuch) return;
      size += c.length;
      if (size > MAX_OUTPUT) {
        // Once: what was kept is let go, nothing more is kept, and the program is stopped.
        tooMuch = true;
        chunks = [];
        killProgram(child);
        settle(() => reject(new StoreRunError('The system’s store answered with more than expected.')));
      } else chunks.push(c);
    });
    // stderr is never read or kept (it could name a key or a certificate): what happened is told by the exit code.
    child.stderr!.resume();
    // A program that exits without reading its input closes the pipe: that is not a failure of ours.
    child.stdin!.on('error', () => {});
    child.on('error', () => settle(() => reject(notStarted())));
    child.on('close', (code) => settle(() => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks) })));
    child.stdin!.end(options.input ? Buffer.from(options.input) : undefined);
  });

/** A certificate Node has read, with what is needed to match and chain it. */
export interface ParsedCertificate {
  der: Uint8Array;
  cert: X509Certificate;
  /** The certificate's SHA-1 (lowercase hex): how the system names it. */
  sha1: string;
  fingerprint256: string;
}

// Not for trust: `security find-identity` and Windows name each identity by its certificate's SHA-1, so
// this is only how a certificate is matched to that name; it is Node's own X509Certificate.fingerprint.
// Trust uses the SHA-256 fingerprint (web app, digitalIds.ts).
function parseCertificate(der: Uint8Array): ParsedCertificate | null {
  try {
    const cert = new X509Certificate(der);
    return { der, cert, sha1: cert.fingerprint.replaceAll(':', '').toLowerCase(), fingerprint256: cert.fingerprint256 };
  } catch {
    // Not a certificate Node can read: not part of any chain, and not an ID.
    return null;
  }
}

/** Reads each certificate once (at most MAX_CERTIFICATES); those Node cannot read are left out. */
export function parseCertificates(ders: readonly Uint8Array[]): ParsedCertificate[] {
  const out: ParsedCertificate[] = [];
  for (const der of ders.slice(0, MAX_CERTIFICATES)) {
    const parsed = parseCertificate(der);
    if (parsed) out.push(parsed);
  }
  return out;
}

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

const PEM_BEGIN = '-----BEGIN CERTIFICATE-----';
const PEM_END = '-----END CERTIFICATE-----';

/**
 * The certificates in PEM text (`security find-certificate -a -p`), as DER. Found by scanning for
 * the markers with indexOf, so the time is linear in the text however many markers there are.
 */
export function pemCertificates(text: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  let from = 0;
  let endAt = -1;
  while (out.length < MAX_CERTIFICATES) {
    const begin = text.indexOf(PEM_BEGIN, from);
    if (begin < 0) break;
    const bodyStart = begin + PEM_BEGIN.length;
    // The nearest END is looked for again only once it has been passed.
    if (endAt < bodyStart) endAt = text.indexOf(PEM_END, bodyStart);
    if (endAt < 0) break;
    const nextBegin = text.indexOf(PEM_BEGIN, bodyStart);
    if (nextBegin >= 0 && nextBegin < endAt) {
      // This BEGIN is never closed before the next one starts: carry on from that one.
      from = nextBegin;
      continue;
    }
    from = endAt + PEM_END.length;
    const length = endAt - bodyStart;
    // Too long to be a certificate (with its line breaks allowed for): skipped before it is decoded.
    if (length === 0 || length > MAX_CERTIFICATE_CHARS + 2048) continue;
    const body = text.slice(bodyStart, endAt);
    if (!/^[A-Za-z0-9+/=\s]+$/.test(body)) continue;
    const der = new Uint8Array(Buffer.from(body.replace(/\s+/g, ''), 'base64'));
    if (der.length > 0 && der.length <= MAX_CERTIFICATE_BYTES) out.push(der);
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

/**
 * The issuers of `leaf` found in `pool`, nearest first, up to a self-signed root or a missing link.
 * The pool is read already (parseCertificates), once for all the IDs that are looked at.
 */
export function issuersFrom(leaf: ParsedCertificate, pool: readonly ParsedCertificate[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = leaf.cert;
  const seen = new Set([leaf.fingerprint256]);
  for (let depth = 0; depth < 10; depth++) {
    if (at.checkIssued(at)) break;
    const current = at;
    const next = pool.find((p) => !seen.has(p.fingerprint256) && current.checkIssued(p.cert) && current.verify(p.cert.publicKey));
    if (!next) break;
    seen.add(next.fingerprint256);
    out.push(next.der);
    at = next.cert;
  }
  return out;
}

/** The issuers of `leaf` found in `pool`, nearest first (reads the pool; see issuersFrom to read it once for many). */
export function issuersOf(leaf: Uint8Array, pool: readonly Uint8Array[]): Uint8Array[] {
  const parsed = parseCertificate(leaf);
  return parsed ? issuersFrom(parsed, parseCertificates(pool)) : [];
}

/** Extended key usages that may sign documents; a code signing or TLS server certificate is not a Digital ID. */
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
  const parsed = parseCertificate(der);
  return parsed ? signsDocumentsCert(parsed.cert) : false;
}

function signsDocumentsCert(cert: X509Certificate): boolean {
  if (cert.ca) return false;
  const usages = (cert as X509Certificate & { extKeyUsage?: string[] }).extKeyUsage ?? cert.keyUsage;
  return !usages || usages.length === 0 || usages.some((u) => DOCUMENT_USAGES.has(u));
}

/** The certificate's subject common name, for a label. */
function commonName(cert: X509Certificate): string {
  const subject = cert.subject;
  return /(?:^|\n)CN=([^\n]*)/.exec(subject)?.[1] ?? subject.split('\n')[0] ?? '';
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

  /**
   * Runs a store program. Whatever a runner fails with is replaced by an error that says what
   * happened and nothing else: Node's own messages name the program's full path.
   */
  private async exec(command: string, args: string[], options?: RunOptions): Promise<RunResult> {
    try {
      return await this.run(command, args, options);
    } catch (e) {
      if (e instanceof StoreRunError) throw e;
      throw new StoreRunError(`The ${this.name} could not be used.`);
    }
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
    // Both programs together stay within one listing's time.
    const until = Date.now() + LIST_LIMIT_MS;
    const identities = await this.exec('/usr/bin/security', ['find-identity', ...where], { timeoutMs: LIST_LIMIT_MS });
    if (identities.code !== 0) throw new Error('The Keychain could not be read.');
    const listed = parseFindIdentity(identities.stdout.toString('utf8'));
    if (!listed.length) return [];
    const certs = await this.exec('/usr/bin/security', ['find-certificate', '-a', '-p', ...where], { timeoutMs: Math.max(1, until - Date.now()) });
    if (certs.code !== 0) throw new Error('The Keychain could not be read.');
    // Each certificate is read once, for being an ID and for being in a chain.
    const all = parseCertificates(pemCertificates(certs.stdout.toString('utf8')));
    const bySha1 = new Map(all.map((c) => [c.sha1, c]));
    const out: StoreCertificate[] = [];
    for (const { sha1, name } of listed) {
      const c = bySha1.get(sha1);
      if (!c || !signsDocumentsCert(c.cert)) continue;
      out.push({ sha1, label: name || cleanLabel(commonName(c.cert)), certificate: c.der, others: issuersFrom(c, all) });
    }
    return out;
  }

  private async windowsCertificates(): Promise<StoreCertificate[]> {
    const listing = await this.exec(windowsPowerShell(), powershell(WINDOWS_LIST), { timeoutMs: LIST_LIMIT_MS });
    if (listing.code !== 0) throw new Error('The Windows certificate store could not be read.');
    const { keys, pool } = parseWindowsListing(listing.stdout.toString('utf8'));
    // Each certificate is read once, for being an ID and for being in a chain.
    const ids = parseCertificates(keys);
    const chain = [...parseCertificates(pool), ...ids];
    return ids.filter((c) => signsDocumentsCert(c.cert)).map((c) => ({ sha1: c.sha1, label: cleanLabel(commonName(c.cert)), certificate: c.der, others: issuersFrom(c, chain) }));
  }

  /** Signs `digest` (already hashed with `hash`) with the key of the certificate `sha1` names. */
  async sign(sha1: string, hash: StoreHash, digest: Uint8Array): Promise<Uint8Array> {
    // `sha1` and `hash` come from the page through two processes: only these exact forms reach a program.
    if (typeof sha1 !== 'string' || !/^[0-9a-f]{40}$/.test(sha1)) throw new Error('That Digital ID is not on this computer.');
    if (typeof hash !== 'string' || !Object.hasOwn(DIGEST_LENGTH, hash)) throw new Error('That is not something to sign.');
    if (!(digest instanceof Uint8Array) || digest.byteLength !== DIGEST_LENGTH[hash]) throw new Error('That is not something to sign.');
    if (this.kind === 'keychain') {
      if (!this.helper) throw new Error('This copy of the app cannot sign with Keychain IDs.');
      const r = await this.exec(this.helper, [sha1, hash, ...(this.keychain ? [this.keychain] : [])], { input: digest, timeoutMs: SIGN_LIMIT_MS });
      if (r.code !== 0) throw explainExit('keychain', r.code);
      if (!r.stdout.length || r.stdout.length > MAX_SIGNATURE) throw explainExit('keychain', -1);
      return new Uint8Array(r.stdout);
    }
    if (this.kind === 'windows') {
      const env = { RC_SIGN: `${sha1.toUpperCase()} ${hash.replace('-', '')} ${Buffer.from(digest).toString('base64')}` };
      const r = await this.exec(windowsPowerShell(), powershell(WINDOWS_SIGN), { env, timeoutMs: SIGN_LIMIT_MS });
      if (r.code !== 0) throw explainExit('windows', r.code);
      return parseWindowsSignature(r.stdout.toString('utf8'));
    }
    throw new Error('That Digital ID is not on this computer.');
  }
}
