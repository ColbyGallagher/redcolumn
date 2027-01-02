// The `app` fixture: a fresh redcolumn (a Chromium page on the dev server, or the Electron app with
// its own profile folder) plus the driver in driver.ts. Specs use it the same way in both projects.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { test as base, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { driver, type Driver } from './driver.ts';
import { FAKE_MEDIA } from './media.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

export interface App extends Driver {
  /** 'web' or 'desktop'. */
  readonly kind: 'web' | 'desktop';
  /** Uncaught page errors and console errors since launch. */
  readonly errors: string[];
  /**
   * Desktop on Windows: stands in for the mail program, so none is started. `handler` is whether
   * the registry names one for .eml; `drafts` returns each .eml file the app opened.
   */
  stubMail(handler: boolean): Promise<{ drafts(): Promise<string[]> }>;
  /** Files the app has saved (Save As, Extract, Split...), oldest first. */
  saved(): Promise<Saved[]>;
  /** Print jobs the app has sent, oldest first, with their page counts. Nothing reaches a printer. */
  printed(): Promise<{ pages: number }[]>;
  /** Desktop only: what the last print asked of the printer. */
  printSettings(): Promise<unknown>;
  /** Desktop only: the next native Open dialog picks this file (the web build uses a file chooser instead). */
  answerOpenDialog(file: string): Promise<void>;
  /** Desktop only: how many app windows are open (0 in the web build). */
  windowCount(): Promise<number>;
  /** Desktop only: the second app window, once it is up and its page is ready. */
  secondWindow(): Promise<Driver>;
  /** Desktop only: the running app, for what a test does from the main process. */
  readonly electron?: ElectronApplication;
}

const pdfPageCount = async (b64: string) => (await PDFDocument.load(Buffer.from(b64, 'base64'), { ignoreEncryption: true })).getPageCount();
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** A file the app saved: where a person would have picked a place for it, the test takes it. */
export interface Saved {
  name: string;
  bytes: Buffer;
  /** Desktop only: where the file is, for a test that changes it on disk as another program would. */
  path?: string;
}

/** Imperial feet unless a spec asks otherwise (test.use({ settings: ... })). */
export const IMPERIAL = { unitSystem: 'imperial', lengthUnit: 'ft', areaUnit: 'ft', volumeUnit: 'ft' };

/** Imperial feet with Preferences › Keep the Toolbar on One Row on (off by default): controls that do not fit fold into More. */
export const ONE_ROW = { ...IMPERIAL, toolbarOneRow: true };

/** Same first-run state everywhere: a fixed author and known settings (apps/web/src/settings/settings.ts). */
function seed({ settings, toolbar }: { settings: Record<string, unknown>; toolbar: string }) {
  try {
    // Once per tab, so a setting a test changes survives a reload.
    if (sessionStorage.getItem('e2e.seeded')) return;
    sessionStorage.setItem('e2e.seeded', '1');
    localStorage.setItem('nb.author', 'E2E Tester');
    localStorage.setItem('nb.settings', JSON.stringify(settings));
    // The app starts with the ribbon, which is taller and so shifts the drawing; most specs use the one-row toolbar.
    if (toolbar === 'simplified') localStorage.setItem('nb.profiles', JSON.stringify({ profiles: [{ id: 'e2e', name: 'Default', state: { toolbarStyle: 'simplified' } }], activeId: 'e2e' }));
  } catch {}
}

/**
 * Stands in for the browser's Save As picker (File System Access API): every file the app writes is
 * kept in window.__e2eSaved instead of opening a dialog the test cannot answer.
 */
function stubSavePicker() {
  const saved: { name: string; b64: string }[] = [];
  Object.assign(window, { __e2eSaved: saved });
  Object.assign(window, {
    showSaveFilePicker: async (opts?: { suggestedName?: string }) => {
      const name = opts?.suggestedName ?? 'untitled';
      const parts: BlobPart[] = [];
      const writable = {
        write: async (data: BlobPart) => void parts.push(data),
        close: async () => {
          const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          saved.push({ name, b64: btoa(bin) });
        },
      };
      return { kind: 'file', name, createWritable: async () => writable, getFile: async () => new File(parts, name) };
    },
  });
}

/**
 * Stands in for printing in the browser: the hidden frame printInFrame (apps/web/src/documents/printPdf.ts)
 * adds to print a PDF is kept in window.__e2ePrinted and never added, so no print dialog opens.
 */
function stubPrintFrame() {
  const printed: string[] = [];
  Object.assign(window, { __e2ePrinted: printed });
  const append = Node.prototype.appendChild;
  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
    if (node instanceof HTMLIFrameElement && node.src.startsWith('blob:') && node.style.visibility === 'hidden') {
      void fetch(node.src)
        .then((r) => r.arrayBuffer())
        .then((b) => {
          const bytes = new Uint8Array(b);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          printed.push(btoa(bin));
        });
      return node;
    }
    return append.call(this, node) as T;
  };
}

function collectErrors(page: Page, errors: string[]) {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('dialog', (d) => void d.accept().catch(() => {}));
}

export const test = base.extend<{ app: App; settings: Record<string, unknown>; toolbar: 'simplified' | 'ribbon'; policy: Record<string, unknown> | null }>({
  settings: [IMPERIAL, { option: true }],
  toolbar: ['simplified', { option: true }],
  // Desktop only: a managed policy file (apps/desktop/src/policy.ts) the app reads as well as the machine's.
  policy: [null, { option: true }],
  // `page` is only used by the web project (the desktop project's is left blank).
  app: async ({ page, settings, toolbar, policy }, use, testInfo) => {
    const errors: string[] = [];
    if (testInfo.project.name === 'desktop') {
      const profile = makeTempDir('rc-e2e-');
      const policyFile = policy ? join(profile, 'policy.json') : '';
      if (policy) writeFileSync(policyFile, JSON.stringify(policy));
      const electronApp = await electron.launch({
        cwd: join(ROOT, 'apps/desktop'),
        args: ['.', `--user-data-dir=${profile}`, ...FAKE_MEDIA],
        // APPDATA too: the assistant's endpoint file lives there (apps/desktop/src/assistant/endpoint.ts),
        // outside the profile, and must not touch the real app's or another test's.
        env: { ...process.env, RECOLUMN_E2E: '1', ELECTRON_DEV: '', APPDATA: profile, XDG_CONFIG_HOME: profile, RECOLUMN_POLICY_FILE: policyFile },
      });
      // Asked for now: a test may quit the app, and there is no asking after that.
      const proc = electronApp.process();
      try {
        // Save dialogs answer themselves: each file goes into `saves`, under the name the app suggested.
        const saves = join(profile, 'saved');
        mkdirSync(saves);
        await electronApp.evaluate(({ dialog }, dir) => {
          let n = 0;
          dialog.showSaveDialog = (async (...args: unknown[]) => {
            const opts = args[args.length - 1] as { defaultPath?: string };
            // A numbered folder each, so two saves under one name are both kept.
            const name = String(opts.defaultPath ?? 'untitled').split(/[\\/]/).pop();
            const sub = `${dir}/${String(++n).padStart(3, '0')}`;
            process.getBuiltinModule('node:fs').mkdirSync(sub);
            return { canceled: false, filePath: `${sub}/${name}` };
          }) as typeof dialog.showSaveDialog;
          // Open dialogs are cancelled unless a test has named the file to pick.
          dialog.showOpenDialog = (async () => {
            const next = (globalThis as unknown as { __e2eOpen?: string }).__e2eOpen;
            delete (globalThis as unknown as { __e2eOpen?: string }).__e2eOpen;
            return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] };
          }) as typeof dialog.showOpenDialog;
        }, saves);
        const stubMail = async (handler: boolean) => {
          await electronApp.evaluate(({ shell }, handler) => {
            const fs = process.getBuiltinModule('node:fs');
            const childProcess = process.getBuiltinModule('node:child_process') as unknown as { execFile: (...args: unknown[]) => unknown };
            const drafts: string[] = [];
            Object.assign(globalThis, { __e2eDrafts: drafts });
            const openPath = shell.openPath.bind(shell);
            shell.openPath = async (file) => {
              if (!file.endsWith('.eml')) return openPath(file);
              drafts.push(fs.readFileSync(file, 'latin1'));
              return '';
            };
            shell.openExternal = async () => {};
            const execFile = childProcess.execFile;
            childProcess.execFile = (...args: unknown[]) => {
              const query = args[1] as string[];
              if (!String(args[0]).endsWith('reg.exe')) return execFile(...args);
              if (/\\Clients\\Mail/i.test(query[1] ?? '')) {
                const done = args.at(-1) as (err: Error | null, stdout: string) => void;
                done(null, '');
                return;
              }
              if (!/\\\.eml|RcE2eMail/.test(query[1] ?? '')) return execFile(...args);
              const done = args.at(-1) as (err: Error | null, stdout: string) => void;
              done(null, handler ? '\r\n    (Default)    REG_SZ    RcE2eMail\r\n' : '');
            };
          }, handler);
          return { drafts: () => electronApp.evaluate(() => (globalThis as unknown as { __e2eDrafts: string[] }).__e2eDrafts) };
        };
        const windowCount = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
        const secondWindow = async () => {
          let other: Page | undefined;
          await expect.poll(() => (other = electronApp.windows().find((w) => w !== win)) !== undefined, { timeout: 30_000 }).toBe(true);
          await other!.waitForSelector('.menubar', { timeout: 30_000 });
          await other!.waitForFunction(() => !!window.__nb?.commands);
          return driver(other!);
        };
        const answerOpenDialog = (file: string) => electronApp.evaluate((_e, f) => void ((globalThis as unknown as { __e2eOpen?: string }).__e2eOpen = f), file);
        const saved = async () =>
          readdirSync(saves)
            .sort()
            // The app writes a hidden .tmp file and renames it into place: skip one caught mid-write.
            .flatMap((sub) => readdirSync(join(saves, sub)).filter((name) => !(name.startsWith('.') && name.endsWith('.tmp'))).map((name) => join(saves, sub, name)))
            .filter((f) => statSync(f, { throwIfNoEntry: false })?.size)
            .map((f) => ({ name: basename(f), bytes: readFileSync(f), path: f }));
        const win = await electronApp.firstWindow();
        // Printing answers itself too: the print channels (apps/desktop/src/main.ts) would send the
        // PDF to the system's printer or open a print dialog. Each job is kept with its page count.
        await electronApp.evaluate(({ ipcMain }) => {
          const jobs: { pdf?: Uint8Array; pages: number; done: boolean; settings?: unknown }[] = [];
          const pending = new Map<string, { pages: number; done: boolean; settings?: unknown }>();
          Object.assign(globalThis, { __e2ePrinted: jobs });
          for (const c of ['print:pdf', 'print:begin', 'print:page', 'print:finish', 'print:cancel', 'print:printers', 'print:properties']) ipcMain.removeHandler(c);
          // Two printers that do not exist, so no test depends on the machine's own.
          ipcMain.handle('print:printers', () => ({ printers: [{ name: 'e2e-a', displayName: 'E2E Printer A' }, { name: 'e2e-b', displayName: 'E2E Printer B' }], defaultName: 'e2e-b', properties: false }));
          ipcMain.handle('print:properties', () => undefined);
          ipcMain.handle('print:pdf', (_e, bytes: Uint8Array, settings?: unknown) => void jobs.push({ pdf: bytes, pages: 0, done: true, settings }));
          ipcMain.handle('print:begin', () => {
            const id = `e2e-${pending.size + 1}`;
            const job = { pages: 0, done: false };
            pending.set(id, job);
            jobs.push(job);
            return id;
          });
          ipcMain.handle('print:page', (_e, id: string) => void (pending.get(id)!.pages += 1));
          ipcMain.handle('print:finish', (_e, id: string, settings?: unknown) => void Object.assign(pending.get(id)!, { done: true, settings }));
          ipcMain.handle('print:cancel', (_e, id: string) => void jobs.splice(jobs.indexOf(pending.get(id)!), 1));
        });
        const printed = async () => {
          const jobs = await electronApp.evaluate(() => (globalThis as unknown as { __e2ePrinted: { pdf?: Uint8Array; pages: number; done: boolean }[] }).__e2ePrinted.filter((j) => j.done).map((j) => ({ pdf: j.pdf ? Array.from(j.pdf) : null, pages: j.pages })));
          return Promise.all(jobs.map(async (j) => ({ pages: j.pdf ? await pdfPageCount(toBase64(Uint8Array.from(j.pdf))) : j.pages })));
        };
        collectErrors(win, errors);
        await win.waitForSelector('.menubar', { timeout: 30_000 });
        await win.evaluate(seed, { settings, toolbar });
        await win.reload();
        await win.waitForSelector('.menubar', { timeout: 30_000 });
        await win.waitForFunction(() => !!window.__nb?.commands);
        const printSettings = () => electronApp.evaluate(() => (globalThis as unknown as { __e2ePrinted: { settings?: unknown }[] }).__e2ePrinted.at(-1)?.settings);
        await use({ kind: 'desktop', errors, stubMail, saved, printed, printSettings, answerOpenDialog, windowCount, secondWindow, electron: electronApp, ...driver(win) });
      } finally {
        // app.exit skips the close handlers, so an unsaved document's "Save changes?" prompt
        // never opens and holds the window (close() would wait on it forever).
        const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once('exit', () => done()));
        await electronApp.evaluate(({ app }) => app.exit(0)).catch(() => {});
        await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
        if (proc.exitCode === null) proc.kill();
        // Windows can hold the profile's files a few seconds after the app has gone (its helper
        // processes exit last). A temp folder left behind must not fail the test.
        try {
          rmSync(profile, { recursive: true, force: true, maxRetries: 25, retryDelay: 400 });
        } catch (err) {
          console.warn(`Could not remove ${profile}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }
    // Select Text and Copy write to the clipboard; the tests read it back.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(seed, { settings, toolbar });
    await page.addInitScript(stubSavePicker);
    await page.addInitScript(stubPrintFrame);
    collectErrors(page, errors);
    await page.goto('/');
    await page.waitForSelector('.menubar');
    await page.waitForFunction(() => !!window.__nb?.commands);
    const saved = async () =>
      (await page.evaluate(() => (window as unknown as { __e2eSaved: { name: string; b64: string }[] }).__e2eSaved)).map((f) => ({ name: f.name, bytes: Buffer.from(f.b64, 'base64') }));
    const printed = async () => Promise.all((await page.evaluate(() => (window as unknown as { __e2ePrinted: string[] }).__e2ePrinted)).map(async (b64) => ({ pages: await pdfPageCount(b64) })));
    await use({ kind: 'web', errors, stubMail: async () => { throw new Error('The web build has no mail stub.'); }, saved, printed, printSettings: async () => undefined, answerOpenDialog: async () => {}, windowCount: async () => 0, secondWindow: async () => { throw new Error('The web build has one window.'); }, ...driver(page) });
  },
});

/** Opens a collapsed ribbon group's flyout if responsive collapse folded it into a dropdown button. */
export async function openRibbonGroup(app: App, groupId: string): Promise<void> {
  const toggle = app.page.locator(`.rb-group[data-ribbon-group="${groupId}"][data-ribbon-collapsed="true"] .rb-group-toggle`);
  if ((await toggle.count()) > 0 && (await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
}

export { expect };

/** Clicks a button that closes its own window, and waits for the window to close. */
export async function clickThatCloses(win: Page, button: Locator): Promise<void> {
  await Promise.all([
    win.waitForEvent('close'),
    button.click().catch((error: unknown) => {
      // The window can be gone before the click is reported done. Anything else is a failure.
      if (!String(error).includes('has been closed')) throw error;
    }),
  ]);
}
