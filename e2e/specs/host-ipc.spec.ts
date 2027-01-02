// The Electron side of hosting (apps/desktop/src/host/ipc.ts), in the real app with hosting switched
// on as a development run switches it on: a stand-in server bundle and a temporary data folder, so
// nothing is downloaded or started. The screens have their own spec, and the controller and bridge
// their own unit tests.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { makeTempDir, removeTempDir } from '../../scripts/lib/safe-node.mjs';

/** What this spec calls of window.redcolumn (apps/web/src/desktop/host.ts). */
type HostWindow = {
  redcolumn?: { host?: { state(): Promise<unknown>; check(): Promise<{ requiredBytes: number; freeBytes: number }> } };
};

const ROOT = resolve(import.meta.dirname, '../..');
const APP = join(ROOT, 'apps/desktop');

/** The names in DesktopHostBridge, as the page's types declare them. */
function bridgeMethods(): string[] {
  const source = readFileSync(join(ROOT, 'apps/web/src/desktop/host.ts'), 'utf8');
  const body = /export interface DesktopHostBridge \{([\s\S]*?)\n\}/.exec(source)![1]!;
  return [...body.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]!).sort();
}

/** One request of the DevTools protocol. */
function ask<T>(url: string, method: string, params: object = {}): Promise<T> {
  return new Promise((done, fail) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => fail(new Error(`no answer to ${method}`)), 10_000);
    socket.onerror = () => fail(new Error(`no connection for ${method}`));
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
    socket.onmessage = (event) => {
      const answer = JSON.parse(String(event.data)) as { id?: number; result: T };
      if (answer.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      done(answer.result);
    };
  });
}

/** The text on the page of the app listening for DevTools on `port`. */
async function shown(port: number): Promise<string> {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((t) => t.type === 'page');
  if (!page) return '';
  const { result } = await ask<{ result: { value: string } }>(page.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true });
  return result.value;
}

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });

test('hosting switched on: the page is answered, others are not, and opening the app during a quit is not lost', async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the Electron app only');
  test.skip(process.platform !== 'win32' || process.arch !== 'x64', 'hosting is offered on 64-bit Windows only (host/offer.ts)');
  test.setTimeout(150_000);

  const root = makeTempDir('rc-e2e-host-');
  const profile = join(root, 'profile');
  const hostDir = join(root, 'server');
  mkdirSync(join(hostDir, 'dist'), { recursive: true });
  mkdirSync(profile);
  writeFileSync(join(hostDir, 'dist', 'hosted.mjs'), '');
  const env = {
    ...process.env,
    RECOLUMN_E2E: '1',
    ELECTRON_DEV: '',
    APPDATA: profile,
    LOCALAPPDATA: profile,
    RECOLUMN_HOSTING: '1',
    RECOLUMN_HOST_DIR: hostDir,
    RECOLUMN_HOST_NODE: process.execPath,
    RECOLUMN_HOST_DATA: join(root, 'data'),
  } as Record<string, string>;
  const args = ['.', `--user-data-dir=${profile}`];
  const app = await electron.launch({ cwd: APP, args, env });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => !!(window as unknown as HostWindow).redcolumn?.host);
    expect(await page.evaluate(() => Object.keys((window as unknown as HostWindow).redcolumn!.host!).sort())).toEqual(bridgeMethods());
    expect(await page.evaluate(() => (window as unknown as HostWindow).redcolumn!.host!.state())).toEqual({ phase: 'not-set-up' });
    const check = await page.evaluate(() => (window as unknown as HostWindow).redcolumn!.host!.check());
    expect(check.requiredBytes).toBe(5 * 1024 ** 3);
    expect(check.freeBytes).toBeGreaterThan(0);

    // The same preload in a window the app did not make: with a page of its own, and with the app's.
    for (const url of ['data:text/html,<title>other</title>', page.url()]) {
      const answer = await app.evaluate(
        async ({ BrowserWindow }, { url, preload }) => {
          const other = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true } });
          await other.loadURL(url);
          try {
            return await other.webContents.executeJavaScript(
              `window.redcolumn?.host ? Promise.allSettled([window.redcolumn.host.state(), window.redcolumn.host.backupStatus(), window.redcolumn.host.recoveryKey(), window.redcolumn.host.restore({})]).then((all) => all.every((one) => one.status === 'rejected') ? 'refused' : 'answered') : 'refused'`,
            );
          } finally {
            other.destroy();
          }
        },
        { url, preload: join(APP, 'dist', 'preload.js') },
      );
      expect(answer, url).toBe('refused');
    }

    // Make stopping take a while, as a running server and database do.
    await app.evaluate(async (_electron, file) => {
      const { HostBridge } = process.mainModule!.require(file) as { HostBridge: { prototype: { shutdown: () => Promise<string> } } };
      const shutdown = HostBridge.prototype.shutdown;
      HostBridge.prototype.shutdown = async function (this: unknown) {
        await new Promise((done) => setTimeout(done, 8000));
        return shutdown.call(this);
      };
    }, join(APP, 'dist', 'host', 'bridge.js'));

    const port = await freePort();
    const file = join(root, 'opened while quitting.pdf');
    writeFileSync(file, readFileSync(join(ROOT, 'e2e/fixtures/paper.pdf')));
    // Electron's own program: what Playwright spawned can be a shell around it.
    const exe = createRequire(join(APP, 'package.json'))('electron') as string;
    const closed = app.waitForEvent('close', { timeout: 60_000 });
    await app.evaluate(({ app }) => void setTimeout(() => app.quit(), 0));
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    // As Explorer does for a double-clicked PDF. It finds the lock held, hands over and ends.
    // Its output is not read: the processes Electron leaves behind would hold the pipes open.
    await new Promise<void>((done, fail) => {
      // With a link too: it would open a window at once, in an app that is going. Last, as Electron
      // ends a start that has more after a URL.
      const second = spawn(exe, [...args, `--remote-debugging-port=${port}`, file, 'redcolumn://join/?v=9'], { cwd: APP, env, stdio: 'ignore' });
      second.on('error', fail);
      second.on('exit', () => done());
    });
    await new Promise((done) => setTimeout(done, 2000));
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 'nothing is opened while quitting').toBe(0);
    await closed;

    // The app comes back with what that launch was asked to open. It is not Playwright's child, and
    // connectOverCDP cannot take over an Electron app, so it is asked over its debugging port.
    await expect.poll(() => shown(port).catch(() => ''), { timeout: 45_000 }).toMatch(/opened while\s+quitting/);
    await expect.poll(() => shown(port).catch(() => ''), { message: 'the link came along' }).toMatch(/made by a newer redcolumn/);
    // Nothing else holds a handle on it, so it is ended by its own process id.
    const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const { processInfo } = await ask<{ processInfo: { type: string; id: number }[] }>(webSocketDebuggerUrl, 'SystemInfo.getProcessInfo');
    process.kill(processInfo.find((p) => p.type === 'browser')!.id);
  } finally {
    await app.close().catch(() => {});
    // Electron's child processes can hold the profile for a moment after it has gone.
    // A failure to clear up is not allowed to hide why the test failed.
    await expect
      .poll(() => {
        try {
          removeTempDir(root);
          return true;
        } catch {
          return false;
        }
      }, { timeout: 30_000 })
      .toBe(true)
      .catch((err: unknown) => console.warn(`Left behind: ${root}: ${String(err)}`));
  }
});
