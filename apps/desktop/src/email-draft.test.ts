import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { removeTempDir } from './safe.ts';
import { buildDraft, checkDraft, hasEmlHandler, MAX_ATTACHMENT_BYTES, openDraft, sharingOff } from './email-draft.ts';

// Every byte value, after the PDF header, long enough to need many base64 lines.
const pdf = new Uint8Array([...Buffer.from('%PDF-1.7\n'), ...Array.from({ length: 1000 }, (_, i) => i % 256)]);

const build = (fileName: string, subject: string) => buildDraft(checkDraft(pdf, fileName, subject), 'BOUNDARY').toString('latin1');

/** Header lines unfolded, as a mail program reads them. */
const headers = (part: string) => part.split('\r\n\r\n')[0]!.replace(/\r\n /g, ' ').split('\r\n');

/** RFC 2047 encoded words back to text; space between adjacent words is not part of it. */
const words = (value: string) => value.replace(/\?=\s+=\?/g, '?==?').replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b64: string) => Buffer.from(b64, 'base64').toString('utf8'));

/** The RFC 2231 or quoted filename parameter back to text. */
function fileNameOf(eml: string): string {
  const line = headers(eml.split(/^--BOUNDARY/m)[2]!.slice(2)).find((l) => l.startsWith('Content-Disposition'))!;
  const quoted = /filename="([^"]*)"/.exec(line);
  if (quoted) return quoted[1]!;
  return decodeURIComponent([...line.matchAll(/filename\*(?:\d+\*)?=(?:UTF-8'')?([^;\s]+)/g)].map((m) => m[1]).join(''));
}

test('the draft is unsent, and the attachment is the PDF byte for byte', () => {
  const eml = build('plan (page 2).pdf', 'plan.pdf');
  assert.deepEqual(headers(eml).slice(0, 2), ['X-Unsent: 1', 'Subject: plan.pdf']);
  const part = eml.split(/^--BOUNDARY/m)[2]!;
  assert.match(part, /Content-Transfer-Encoding: base64/);
  assert.deepEqual(new Uint8Array(Buffer.from(part.split('\r\n\r\n')[1]!, 'base64')), pdf);
  assert.equal(fileNameOf(eml), 'plan (page 2).pdf');
  assert.ok(eml.endsWith('\r\n--BOUNDARY--\r\n'));
});

test('a view into a larger buffer attaches only its own bytes', () => {
  const big = new Uint8Array(pdf.length + 20);
  big.set(pdf, 10);
  const eml = buildDraft(checkDraft(big.subarray(10, 10 + pdf.length), 'a.pdf', ''), 'BOUNDARY').toString('latin1');
  assert.deepEqual(new Uint8Array(Buffer.from(eml.split(/^--BOUNDARY/m)[2]!.split('\r\n\r\n')[1]!, 'base64')), pdf);
});

test('line breaks in the name or subject cannot add a header or a part', () => {
  const eml = build('a.pdf"\r\nBcc: x\r\n\r\n--BOUNDARY', 'hello\r\nBcc: someone\n\nbody more');
  assert.equal(eml.match(/^Bcc:/gm), null);
  assert.equal(eml.match(/^--BOUNDARY/gm)!.length, 3);
  assert.equal(headers(eml)[1], 'Subject: hello Bcc: someone body more');
  assert.doesNotMatch(fileNameOf(eml), /[\r\n"\\/:]/);
});

test('non-ASCII names and subjects are encoded, and decode back', () => {
  const name = 'Plán – 図面 résumé 😀.pdf';
  const eml = build(name, `Étage 2 – ${'図'.repeat(60)}`);
  assert.ok([...eml].every((c) => c.charCodeAt(0) < 128));
  assert.equal(words(headers(eml)[1]!.slice('Subject: '.length)), `Étage 2 – ${'図'.repeat(60)}`);
  assert.equal(fileNameOf(eml), name);
  const type = headers(eml.split(/^--BOUNDARY/m)[2]!.slice(2))[0]!;
  assert.equal(words(/name="(.*)"/.exec(type)![1]!), name);
});

test('an encoded word in the text is not taken as one', () => {
  const eml = build('=?UTF-8?B?eA==?=.pdf', '=?UTF-8?B?eA==?=');
  assert.equal(words(headers(eml)[1]!.slice('Subject: '.length)), '=?UTF-8?B?eA==?=');
});

test('no line is longer than 78 characters, however long the name and subject', () => {
  for (const ch of ['a', ' ', 'é', '図', '😀']) {
    const eml = build(`x${ch.repeat(400)}x.pdf`, ch.repeat(999 / ch.length));
    for (const line of eml.split('\r\n')) assert.ok(line.length <= 78, `${line.length}: ${line}`);
    assert.doesNotMatch(eml, /(?<!\r)\n/);
  }
});

test('only a PDF of a sensible size with a name and subject is taken', () => {
  assert.throws(() => checkDraft('%PDF-', 'a.pdf', ''), /PDF/);
  assert.throws(() => checkDraft(new Uint8Array(Buffer.from('MZ executable')), 'a.pdf', ''), /PDF/);
  const huge = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
  huge.set(pdf);
  assert.throws(() => checkDraft(huge, 'a.pdf', ''), /too large/);
  assert.throws(() => checkDraft(pdf, '', ''), /file name/);
  assert.throws(() => checkDraft(pdf, 7, ''), /file name/);
  assert.throws(() => checkDraft(pdf, 'a'.repeat(1001), ''), /file name/);
  assert.throws(() => checkDraft(pdf, 'a.pdf', null), /subject/);
  assert.throws(() => checkDraft(pdf, 'a.pdf', 'a'.repeat(1001)), /subject/);
  assert.equal(checkDraft(pdf, '..\\..\\evil.exe', '').fileName, '.._.._evil.exe.pdf');
  assert.equal(checkDraft(pdf, 'CON.pdf', '').fileName, '_CON.pdf');
});

test('the draft is written to a new folder of its own and opened', async () => {
  let opened = '';
  await openDraft(checkDraft(pdf, 'a.pdf', 's'), { hasHandler: async () => true, open: async (file) => ((opened = file), '') });
  try {
    assert.match(opened, /redcolumn-email-.*redcolumn-email\.eml$/);
    assert.match(readFileSync(opened, 'latin1'), /^X-Unsent: 1\r\n/);
  } finally {
    removeTempDir(dirname(opened));
  }
});

test('with no program for .eml nothing is written or opened', async () => {
  let opened = false;
  await assert.rejects(openDraft(checkDraft(pdf, 'a.pdf', ''), { hasHandler: async () => false, open: async () => ((opened = true), '') }), /No program/);
  assert.equal(opened, false);
});

test('a failure to open is reported and the draft deleted', async () => {
  let opened = '';
  await assert.rejects(openDraft(checkDraft(pdf, 'a.pdf', ''), { hasHandler: async () => true, open: async (file) => ((opened = file), 'Failed to open path') }), /Failed to open path/);
  assert.equal(existsSync(dirname(opened)), false);
});

test('an open that is still waiting (Windows asking which app) counts as opened', async () => {
  let opened = '';
  await openDraft(checkDraft(pdf, 'a.pdf', ''), { hasHandler: async () => true, open: (file) => ((opened = file), new Promise<string>(() => {})), waitMs: 10 });
  assert.equal(existsSync(opened), true);
  removeTempDir(dirname(opened));
});

/** A registry of `key` or `key /v name` → reg.exe's output. */
const registry = (entries: Record<string, string>) => async (args: string[]) => entries[args[0]!] ?? '';
const sz = (value: string) => `\r\nHKEY_X\r\n    (Default)    REG_SZ    ${value}\r\n`;
const CHOICE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.eml\\UserChoice';

test('a .eml handler is one with a command to open it', async () => {
  assert.equal(await hasEmlHandler(registry({})), false);
  // A type left behind by a program that is gone.
  assert.equal(await hasEmlHandler(registry({ 'HKCR\\.eml': sz('Gone.File.eml') })), false);
  assert.equal(await hasEmlHandler(registry({ 'HKCR\\.eml': sz('(value not set)') })), false);
  const command = sz('"mail.exe" "%1"');
  assert.equal(await hasEmlHandler(registry({ 'HKCR\\.eml': sz('Mail.File.eml'), 'HKCR\\Mail.File.eml\\shell\\open\\command': command })), true);
  assert.equal(await hasEmlHandler(registry({ [CHOICE]: sz('Applications\\mail.exe'), 'HKCR\\Applications\\mail.exe\\shell\\open\\command': command })), true);
  assert.equal(
    await hasEmlHandler(registry({ 'HKCR\\.eml\\OpenWithProgids': '\r\nHKEY_X\r\n    Windows Mail.Message    REG_NONE    \r\n', 'HKCR\\Windows Mail.Message\\shell\\open\\command': command })),
    true,
  );
});

test('policy that turns off File > Share also refuses the draft', () => {
  assert.equal(sharingOff([]), false);
  assert.equal(sharingOff(['file.print', 'tools.*']), false);
  assert.equal(sharingOff(['file.share']), true);
  assert.equal(sharingOff(['file.*']), true);
});
