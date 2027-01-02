import { BrowserWindow, type WebContentsPrintOptions } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRINT_MODE, type PrintMode } from './capabilities';
import { cupsEnv, defaultPrinterCommand, jobSettings, lpArgs, macPrinterSettingsUrl, parseDefaultPrinter, parseLpstatPrinters, printOptions } from './printOptions';
import { printPdfFileWindows, printPdfWindows } from './printWindows';
import { makeTempDir } from './safe';

/** Hidden print windows show only images this process wrote, so scripts are off. */

/** Writes the bytes to a file in a new private folder (see removeTemp). */
async function writeTemp(bytes: Uint8Array, ext: string): Promise<string> {
  const file = path.join(makeTempDir('redcolumn-'), `redcolumn.${ext}`);
  await fs.writeFile(file, bytes, { mode: 0o600 });
  return file;
}

/** Deletes a file from writeTemp and its folder. */
const removeTemp = (file: string) => fs.rm(path.dirname(file), { recursive: true, force: true }).catch(() => undefined);

/** The system print verb hands the file to another program, which may take a while to open it. */
function forget(file: string) {
  setTimeout(() => void removeTemp(file), 10 * 60_000);
}

/** Prints a PDF the Chromium viewer loaded. Often blank: the plugin does not paint headless. */
export async function printViewer(file: string): Promise<void> {
  // The PDF viewer is a built-in extension and needs scripts.
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
  try {
    await win.loadURL(pathToFileURL(file).href);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await printContents(win);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

export interface PrintPage {
  file: string;
  /** Page size in points, which decides the paper orientation. */
  width: number;
  height: number;
}

/** The print document for drawn pages. Each page keeps its own orientation. */
export function imagesHtml(pages: PrintPage[]): string {
  const landscape = (p: PrintPage) => p.width > p.height;
  const all = pages.every(landscape) ? 'landscape' : pages.some(landscape) ? null : 'portrait';
  const pageRules = all
    ? `@page{size:${all};margin:0}`
    : '@page{margin:0}@page land{size:landscape;margin:0}@page port{size:portrait;margin:0}.land{page:land}.port{page:port}';
  const body = pages
    .map((p) => `<div class="page ${landscape(p) ? 'land' : 'port'}"><img src="${encodeURI(path.basename(p.file))}"></div>`)
    .join('');
  return `<!doctype html><meta charset="utf-8"><title>redcolumn</title><style>${pageRules}html,body{margin:0}.page{width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;break-after:page;overflow:hidden}.page:last-child{break-after:auto}img{max-width:100%;max-height:100%;object-fit:contain}</style>${body}`;
}

interface PrintJob {
  dir: string;
  pages: PrintPage[];
  timer: NodeJS.Timeout;
}

const jobs = new Map<string, PrintJob>();
const MAX_PAGE_BYTES = 256 * 1024 * 1024;

/** Starts a print of drawn pages. Pages arrive one at a time so the window never holds them all. */
export async function beginImagePrint(): Promise<string> {
  const dir = makeTempDir('redcolumn-print-');
  const id = path.basename(dir);
  // A job the window never finishes is cleaned up anyway.
  const timer = setTimeout(() => void endJob(id), 30 * 60_000);
  jobs.set(id, { dir, pages: [], timer });
  return id;
}

export async function addImagePage(id: string, bytes: Uint8Array, type: string, width: number, height: number): Promise<void> {
  const job = jobs.get(id);
  if (!job) throw new Error('That print job has ended.');
  if (bytes.byteLength > MAX_PAGE_BYTES) throw new Error('A page is too large to print.');
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) throw new Error('A page has no size.');
  const ext = type === 'image/jpeg' ? 'jpg' : 'png';
  const file = path.join(job.dir, `page-${String(job.pages.length + 1).padStart(5, '0')}.${ext}`);
  await fs.writeFile(file, bytes);
  job.pages.push({ file, width, height });
}

/** Runs a CUPS command in the C locale (its output is parsed) and gives its output, or null. */
function cups(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => execFile(command, args, { windowsHide: true, timeout: 5000, env: cupsEnv(process.env) }, (err, stdout) => resolve(err ? null : stdout)));
}

async function printerNames(): Promise<{ name: string; displayName: string }[]> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
  const list = (await win?.webContents.getPrintersAsync()) ?? [];
  if (list.length || process.platform === 'win32') return list.map((p) => ({ name: p.name, displayName: p.displayName || p.name }));
  // macOS and Linux: Chromium found none (or there is no window); ask CUPS, as lp prints to its queues.
  return parseLpstatPrinters((await cups('lpstat', ['-p'])) ?? '').map((p) => ({ name: p.name, displayName: p.name }));
}

async function defaultPrinter(): Promise<string | null> {
  const [command, args] = defaultPrinterCommand(process.platform);
  if (process.platform !== 'win32') {
    const out = await cups(command, args);
    return out === null ? null : parseDefaultPrinter(process.platform, out);
  }
  return new Promise((resolve) => execFile(command, args, { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err ? null : parseDefaultPrinter(process.platform, stdout))));
}

/** The computer's printers, the default one, and whether their own settings window can be opened. */
export async function listPrinters() {
  const [printers, fallback] = await Promise.all([printerNames(), defaultPrinter()]);
  return { printers, defaultName: fallback, properties: process.platform === 'win32' || process.platform === 'darwin' };
}

/**
 * A listed printer's own settings: Windows' Printing Preferences for that printer, or on a Mac
 * Printers & Scanners in System Settings, where the printer is chosen for its options and queue.
 */
export async function printerProperties(name: string): Promise<void> {
  const supported = process.platform === 'win32' || process.platform === 'darwin';
  if (!supported || !(await printerNames()).some((p) => p.name === name)) throw new Error('That printer is not available.');
  // An argument list, no shell: the printer's name is never read as a command.
  const child =
    process.platform === 'darwin'
      ? spawn('open', [macPrinterSettingsUrl(os.release())], { detached: true, stdio: 'ignore' })
      : spawn('rundll32.exe', ['printui.dll,PrintUIEntry', '/e', '/n', name], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

/** Prints the drawn pages: through the system's dialog, or straight to the printer `settings` names. */
export async function finishImagePrint(id: string, settings?: unknown): Promise<void> {
  const options = settings === undefined ? { silent: false } : printOptions(jobSettings(settings, (await printerNames()).map((p) => p.name)));
  const job = jobs.get(id);
  if (!job) throw new Error('That print job has ended.');
  try {
    if (!job.pages.length) return;
    const file = path.join(job.dir, 'print.html');
    await fs.writeFile(file, imagesHtml(job.pages));
    // Spelled out here, not in a shared constant, so the CI scan (Electronegativity) can see it.
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, javascript: false } });
    try {
      await win.loadFile(file);
      await printContents(win, options);
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  } finally {
    await endJob(id);
  }
}

export async function cancelImagePrint(id: string): Promise<void> {
  await endJob(id);
}

async function endJob(id: string) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  clearTimeout(job.timer);
  await fs.rm(job.dir, { recursive: true, force: true }).catch(() => undefined);
}

function printContents(win: BrowserWindow, options: WebContentsPrintOptions = { silent: false }): Promise<void> {
  return new Promise((resolve, reject) => {
    win.webContents.print(options, (success, reason) => {
      if (success || /cancel/i.test(reason ?? '')) resolve();
      else reject(new Error(reason || 'Print failed'));
    });
  });
}

/** Asks the operating system to print the file with whatever handles PDFs. */
export function printVerb(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (code: number | null) => (code === 0 ? resolve() : reject(new Error('The system print command failed')));
    if (process.platform === 'win32') {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:RECOLUMN_PRINT -Verb Print'], {
        windowsHide: true,
        env: { ...process.env, RECOLUMN_PRINT: file },
      });
      child.on('error', reject);
      child.on('exit', done);
      return;
    }
    const child = spawn('lp', [file], { windowsHide: true });
    child.on('error', reject);
    child.on('exit', done);
  });
}

export async function printBytes(bytes: Uint8Array, mode: PrintMode = PRINT_MODE): Promise<void> {
  const file = await writeTemp(bytes, 'pdf');
  try {
    if (mode === 'viewer') await printViewer(file);
    else if (mode === 'verb') await printVerb(file);
    else throw new Error('Image printing is drawn in the window');
  } finally {
    forget(file);
  }
}

/**
 * Prints a vector PDF directly to the chosen printer without rasterizing it through HTML.
 * Uses Direct2D/WinRT on Windows and CUPS `lp` on macOS and Linux.
 */
export async function printPdfDirect(bytes: Uint8Array, settings: unknown): Promise<void> {
  const validated = jobSettings(settings, (await printerNames()).map((p) => p.name));
  const file = await writeTemp(bytes, 'pdf');
  try {
    if (process.platform === 'win32') {
      await printPdfWindows(file, validated);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn('lp', lpArgs(validated, file), { windowsHide: true });
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || 'The system print command failed'))));
    });
  } finally {
    await removeTemp(file);
  }
}

/**
 * Prints an existing PDF file directly without opening a window.
 * Sends to `printer` when given (`--print-to`) or to the system default printer (`--print`).
 */
export async function printPdfFile(file: string, printer: string | null): Promise<void> {
  const resolved = path.resolve(file);
  if (process.platform === 'win32') {
    const target = printer || (await defaultPrinter());
    if (!target) throw new Error('No default printer is set.');
    await printPdfFileWindows(resolved, target);
    return;
  }
  const args = printer ? ['-d', printer, '--', resolved] : ['--', resolved];
  await new Promise<void>((resolve, reject) => {
    const child = spawn('lp', args, { windowsHide: true });
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || 'The system print command failed'))));
  });
}
