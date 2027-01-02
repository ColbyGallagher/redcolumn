import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { printPdfFileWindows, printPdfWindows } from './printWindows.ts';
import { makeTempDir } from './safe.ts';

function hasMicrosoftPrintToPdf(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Printer -Name "Microsoft Print to PDF" -ErrorAction SilentlyContinue) -ne $null'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return out.trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

function minimalVectorPdf(width: number, height: number): Buffer {
  const stream = `BT /F1 18 Tf 72 ${Math.round(height - 100)} Td (Vector Print Test) Tj ET\n0.5 w 72 ${Math.round(height - 120)} m ${Math.round(width - 72)} ${Math.round(height - 120)} l S\n`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj`,
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >> stream\n${stream}endstream endobj`,
  ];
  let s = '%PDF-1.4\n';
  const off = [0];
  for (const o of objs) {
    off.push(s.length);
    s += `${o}\n`;
  }
  const xref = s.length;
  s += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < off.length; i++) s += `${String(off[i]).padStart(10, '0')} 00000 n \n`;
  s += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(s, 'latin1');
}

test('Windows Direct2D vector print preserves vector fonts and avoids rasterizing pages', { skip: !hasMicrosoftPrintToPdf() }, async () => {
  const dir = makeTempDir('redcolumn-winprint-test-');
  const inFile = path.join(dir, 'in.pdf');
  const outFile = path.join(dir, 'out.pdf');
  try {
    await fs.writeFile(inFile, minimalVectorPdf(595, 842));
    await printPdfWindows(inFile, { deviceName: 'Microsoft Print to PDF', copies: 1, width: 595, height: 842, greyscale: false }, outFile);
    const printed = (await fs.readFile(outFile)).toString('latin1');
    assert.match(printed, /\/Font\b/, 'printed PDF keeps vector font objects');
    assert.doesNotMatch(printed, /\/Subtype\s*\/Image\b/, 'printed PDF does not rasterize the page to an image');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Windows shell-verb direct print uses default printer settings and preserves vector output', { skip: !hasMicrosoftPrintToPdf() }, async () => {
  const dir = makeTempDir('redcolumn-winprint-shell-test-');
  const inFile = path.join(dir, 'sheet.pdf');
  const outFile = path.join(dir, 'out.pdf');
  try {
    await fs.writeFile(inFile, minimalVectorPdf(595, 842));
    await printPdfFileWindows(inFile, 'Microsoft Print to PDF', outFile);
    const printed = (await fs.readFile(outFile)).toString('latin1');
    assert.match(printed, /\/Font\b/, 'printed PDF keeps vector font objects');
    assert.doesNotMatch(printed, /\/Subtype\s*\/Image\b/, 'printed PDF does not rasterize the page to an image');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
