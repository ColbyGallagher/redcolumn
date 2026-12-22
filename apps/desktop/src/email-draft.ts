/**
 * Email with an attachment (issue #756). A mailto: link cannot carry a file, so on Windows the page
 * hands the PDF to the main process, which writes a draft message (.eml, `X-Unsent: 1`) into a
 * private temporary folder and opens it with the program that handles .eml files.
 *
 * Nothing from the page reaches a path or a command line: the draft has a fixed name, and the file
 * name and subject go only into encoded MIME headers.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFileName } from './file-names';
import { makeTempDir, removeTempDir } from './safe';

/** More than any mail service takes; it keeps a runaway page from filling memory and disk. */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_TEXT = 1000;

export interface Draft {
  bytes: Uint8Array;
  fileName: string;
  subject: string;
}

/** Text without control characters (line breaks above all) and without half a surrogate pair. */
const oneLine = (text: string): string => Buffer.from(text, 'utf8').toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

/** What the page sent, checked and made safe for headers. Throws when it is not a PDF to attach. */
export function checkDraft(bytes: unknown, fileName: unknown, subject: unknown): Draft {
  if (!(bytes instanceof Uint8Array) || Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('Only a PDF can be attached.');
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('The PDF is too large to attach.');
  if (typeof fileName !== 'string' || !fileName || fileName.length > MAX_TEXT) throw new Error('The attachment needs a file name.');
  if (typeof subject !== 'string' || subject.length > MAX_TEXT) throw new Error('That is not a subject.');
  const safe = safeFileName(Buffer.from(fileName, 'utf8').toString('utf8'));
  return { bytes, fileName: /\.pdf$/i.test(safe) ? safe : `${safe}.pdf`, subject: oneLine(subject) };
}

const printable = (text: string): boolean => /^[\x20-\x7e]*$/.test(text) && !text.includes('=?');

/** RFC 2047 encoded words of at most 64 characters each, never splitting a character. */
function encodedWords(text: string): string {
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > 39) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

/** The Content-Disposition file name: plain when short and ASCII, else RFC 2231, in pieces. */
function filenameParameter(name: string): string {
  if (printable(name) && !/["\\]/.test(name) && name.length <= 60) return `filename="${name}"`;
  const pieces = [''];
  for (const ch of name) {
    const encoded = /^[A-Za-z0-9._~-]$/.test(ch) ? ch : [...Buffer.from(ch)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
    if (pieces.at(-1)!.length + encoded.length > 54) pieces.push('');
    pieces[pieces.length - 1] += encoded;
  }
  if (pieces.length === 1) return `filename*=UTF-8''${pieces[0]}`;
  return pieces.map((p, i) => `filename*${i}*=${i ? '' : "UTF-8''"}${p}`).join(';\r\n ');
}

/** The draft message. X-Unsent has mail programs that honour it open the message to be edited and sent. */
export function buildDraft({ bytes, fileName, subject }: Draft, boundary = `redcolumn-${randomBytes(18).toString('hex')}`): Buffer {
  // Older Outlook reads the name from Content-Type, where it takes encoded words.
  const name = printable(fileName) && !/["\\]/.test(fileName) && fileName.length <= 60 ? fileName : encodedWords(fileName);
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  return Buffer.from(
    [
      'X-Unsent: 1',
      `Subject: ${printable(subject) && subject.length <= 67 ? subject : encodedWords(subject)}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed;\r\n boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      '',
      `--${boundary}`,
      `Content-Type: application/pdf;\r\n name="${name}"`,
      `Content-Disposition: attachment;\r\n ${filenameParameter(fileName)}`,
      'Content-Transfer-Encoding: base64',
      '',
      base64.replace(/.{76}(?=.)/g, '$&\r\n'),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
    'ascii',
  );
}

/** `reg query`'s output for one set of arguments; empty when the key or value is not there. */
export type RegQuery = (args: string[]) => Promise<string>;

const regQuery: RegQuery = (args) =>
  new Promise((resolve) => {
    // reg.exe by its fixed path, not PATH.
    const root = process.env.SystemRoot && /^[A-Za-z]:\\/.test(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
    execFile(path.win32.join(root, 'System32', 'reg.exe'), ['query', ...args], { windowsHide: true, timeout: 10_000, encoding: 'utf8' }, (err, stdout) => resolve(err ? '' : stdout));
  });

/**
 * Whether any program is registered for .eml files. Asked first because Electron's shell.openPath
 * cannot tell: with nothing registered, Windows shows "How do you want to open this file?" and
 * openPath still reports success.
 */
export async function hasEmlHandler(query: RegQuery = regQuery): Promise<boolean> {
  const value = (out: string) => /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(out)?.[1];
  const ids = [
    value(await query(['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.eml\\UserChoice', '/v', 'ProgId'])),
    value(await query(['HKCR\\.eml', '/ve'])),
    ...[...(await query(['HKCR\\.eml\\OpenWithProgids'])).matchAll(/^ {4}(.+?) {4}REG_/gm)].map((m) => m[1]),
  ];
  for (const id of new Set(ids)) {
    // A program's id, or Applications\name.exe (chosen with "Open with"); nothing else is looked up.
    if (!id || !/^(Applications\\)?[\w.+ -]{1,200}$/.test(id)) continue;
    if ((await query([`HKCR\\${id}\\shell\\open\\command`])).includes('REG_')) return true;
  }
  return false;
}

export interface DraftSystem {
  hasHandler(): Promise<boolean>;
  /** shell.openPath: an empty string, or why the file could not be opened. */
  open(file: string): Promise<string>;
  /** How long to wait for `open` to report a failure (it stays pending while Windows asks which app). */
  waitMs?: number;
}

/** Writes the draft and opens it. Throws, leaving nothing behind, when it cannot be opened. */
export async function openDraft(draft: Draft, system: DraftSystem): Promise<void> {
  if (!(await system.hasHandler())) throw new Error('No program opens .eml files.');
  const dir = makeTempDir('redcolumn-email-');
  const remove = () => {
    try {
      removeTempDir(dir);
    } catch {
      // Held open by the mail program: the system's temporary-file clean-up takes it.
    }
  };
  try {
    const file = path.join(dir, 'redcolumn-email.eml');
    await fs.writeFile(file, buildDraft(draft), { mode: 0o600 });
    let timer: NodeJS.Timeout | undefined;
    const failed = await Promise.race([system.open(file), new Promise<string>((resolve) => (timer = setTimeout(() => resolve(''), system.waitMs ?? 3000)))]);
    clearTimeout(timer);
    if (failed) throw new Error(failed);
  } catch (err) {
    remove();
    throw err;
  }
  // The mail program may take a while to read it (as for printing, print.ts).
  setTimeout(remove, 10 * 60_000).unref();
}

/** Managed policy that removes File > Share / Email also refuses the draft. */
export function sharingOff(disabledFeatures: readonly string[]): boolean {
  return disabledFeatures.some((f) => f === 'file.share' || (f.endsWith('.*') && 'file.share'.startsWith(f.slice(0, -1))));
}
