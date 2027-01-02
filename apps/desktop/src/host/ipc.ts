// The Electron side of hosting: makes the controller when this run offers hosting (offer.ts), answers
// the page's `host:` channels and stops the server before the app quits. Everything it decides is in
// bridge.ts.
import { app, BrowserWindow, clipboard, dialog, ipcMain, net, safeStorage, shell, utilityProcess, type IpcMainInvokeEvent, type OpenDialogOptions, type SaveDialogOptions, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n';
import { fromApp } from '../paths';
import type { Child } from '../token-ipc';
import { createBackupCalls, type FolderPurpose } from './backup-calls';
import { HostBackups } from './backup-service';
import { HostBridge } from './bridge';
import { POSTGRES_PACKAGE } from './component';
import { electronDownloadFetch, type NetRequestLike } from './download';
import { createFirewall } from './firewall';
import { createHostNetwork, type HostNetwork } from './network';
import { leftOfRemoval } from './removal';
import { createQuitHold, type QuitHoldOptions } from './lifecycle';
import { hostOffer } from './offer';
import { ownHost, type OwnServers } from './ownSignIn';
import { createHostParts } from './parts';
import { asksToStop, createLoginItem } from './startup';
import { checkDataFolder } from './windows';
import { hostPaths } from './config';
import { runProcess, type Run } from './run';

export interface HostIpcOptions {
  /** A smoke run hosts nothing. */
  smoke: boolean;
  /** The servers this app knows, among which it adds its own. */
  servers: OwnServers;
  /** The app's own windows: the only pages that are answered or told of changes. */
  windows: () => Iterable<WebContents>;
  /** What the quit needs to know of an update waiting to be installed. */
  updates: Pick<QuitHoldOptions, 'installsOnQuit' | 'callOffInstall'>;
}

/** Backups are read and written in a process of their own (backup-process.ts). */
function startBackupProcess(): Child {
  const child = utilityProcess.fork(path.join(__dirname, 'backup-process.js'), [], { serviceName: 'redcolumn backups' });
  return {
    post: (message) => child.postMessage(message),
    onMessage: (listener) => void child.on('message', listener),
    onExit: (listener) => void child.once('exit', listener),
    kill: () => void child.kill(),
  };
}

/** A folder for backups, or one to restore from, over the window that asked. */
async function pickFolder(purpose: FolderPurpose, from: WebContents): Promise<string | null> {
  const options: OpenDialogOptions = {
    title: purpose === 'backup' ? t('Choose a folder for backups') : t('Choose the folder to restore from'),
    properties: purpose === 'backup' ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
  };
  const win = BrowserWindow.fromWebContents(from);
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return (!result.canceled && result.filePaths[0]) || null;
}

async function pickKeyFile(from: WebContents): Promise<string | null> {
  const options: SaveDialogOptions = {
    title: t('Save the recovery key'),
    defaultPath: path.join(app.getPath('documents'), 'redcolumn-recovery-key.txt'),
    filters: [{ name: t('Text file'), extensions: ['txt'] }],
  };
  const win = BrowserWindow.fromWebContents(from);
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  return (!result.canceled && result.filePath) || null;
}

/** Windows line ends, for Notepad. */
const keyFile = (key: string): string =>
  [t('Recovery key for your redcolumn backups'), '', key, '', t('Without this key nobody can restore the backups, and nobody can make a new copy of it. Keep it somewhere safe, away from the backups.'), ''].join('\r\n');

/**
 * The bridge to hosting, for the tray, the quit question and updates; `null` where hosting is not
 * offered, and then nothing is registered or created.
 */
export function registerHostIpc(options: HostIpcOptions): HostBridge | null {
  if (options.smoke) return null;
  const folders = hostOffer({
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    env: process.env,
    resourcesPath: process.resourcesPath,
    appDir: path.join(__dirname, '..'),
    exists: existsSync,
  });
  if (!folders) return null;

  const { localAppData, pgBinDir } = folders;
  const paths = hostPaths(localAppData);
  const log = (event: string, code?: string) => console.log(`host: ${event}${code ? ` ${code}` : ''}`);
  const own = ownHost(options.servers);
  const parts = createHostParts({
    ownUserId: own.userId,
    localAppData,
    nodePath: folders.nodePath,
    hostDir: folders.hostDir,
    cipher: safeStorage,
    // `listen` is a development run's own switch (offer.ts).
    listenOnNetwork: async () => folders.listen === true || (await network.listenAllowed()),
    testAddress: folders.testAddress,
    serverPort: folders.serverPort,
    fetch: electronDownloadFetch((request) => net.request(request) as unknown as NetRequestLike),
  });
  if (pgBinDir) {
    parts.install = async () => pgBinDir;
    parts.installed = async () => pgBinDir;
  }
  const backups = new HostBackups({
    parts,
    startProcess: startBackupProcess,
    // Run by the bundled Node, as the controller's other database tasks are.
    admin: { node: folders.nodePath, args: [path.join(folders.hostDir, 'dist', 'host-admin.mjs')] },
    cipher: safeStorage,
    log,
  });
  const bridge = new HostBridge({
    controller: backups.controller,
    backups,
    checkFolder: () => checkDataFolder(paths.root),
    others: () => network.others(),
    async openLogs() {
      await fs.mkdir(paths.logs, { recursive: true });
      if (await shell.openPath(paths.logs)) throw new Error('not opened');
    },
    checkPaths: () => parts.checkFolders(),
    removalLeft: () => leftOfRemoval(paths),
    connectOwnHost: own.connect,
    connectCode: own.code,
    signedInTo: own.signedInTo,
    ownEmail: own.email,
    signedIn: () => own.userId() !== null,
    computerName: os.hostname(),
    downloadBytes: POSTGRES_PACKAGE.size,
    loginItem: createLoginItem(app, app.isPackaged),
    log,
  });

  const { controller } = backups;
  // An end-to-end run never reaches this computer's firewall: the test stands in for PowerShell.
  const testing = !app.isPackaged && process.env.RECOLUMN_E2E === '1';
  const standIn: Run = (...args) => (globalThis as { __rcPowerShell?: Run }).__rcPowerShell?.(...args) ?? Promise.resolve({ code: 1, stdout: '', stderr: '' });
  const network: HostNetwork = createHostNetwork({
    firewall: createFirewall({ run: testing ? standIn : runProcess }),
    program: folders.nodePath,
    config: () => controller.config(),
    updateConfig: (change) => controller.updateConfig(change),
    state: () => controller.state(),
    onChange: (listener) => controller.onChange(listener),
    listening: () => controller.reachable(),
    restart: (listen) => bridge.restart(() => controller.reachable() === listen),
    busy: () => backups.working() !== null,
    looked: () => bridge.redraw(),
    log,
  });

  const isOurs = (event: IpcMainInvokeEvent) => [...options.windows()].includes(event.sender) && fromApp(event);
  const handle = (channel: string, fn: (input: unknown, from: WebContents) => unknown) => {
    ipcMain.handle(channel, (event, input: unknown) => {
      if (!isOurs(event)) throw new Error('Denied');
      return fn(input, event.sender);
    });
  };
  const send = (channel: string, value?: unknown) => {
    for (const contents of options.windows()) if (!contents.isDestroyed()) contents.send(channel, value);
  };
  handle('host:state', () => bridge.state());
  handle('host:network', () => network.view());
  handle('host:allow-network', () => network.allow());
  handle('host:only-this-computer', () => network.onlyThisComputer());
  handle('host:copy-it-details', async () => {
    const text = await network.details(t, POSTGRES_PACKAGE.url);
    if (text) clipboard.writeText(text);
    return text !== null;
  });
  handle('host:check', () => bridge.check());
  handle('host:set-up', (input) => bridge.setUp(input));
  handle('host:start', (input) => bridge.start(input ?? undefined));
  handle('host:account-state', () => bridge.accountState());
  handle('host:sign-in', (input) => bridge.signInWith(input));
  handle('host:sign-in-code', (input) => bridge.signInCode(input));
  handle('host:accounts', () => bridge.accounts());
  handle('host:reset-password', (input) => bridge.resetPassword(input));
  handle('host:stop', () => bridge.stop());
  handle('host:retry', () => bridge.retry());
  handle('host:open-logs', () => bridge.openLogs());
  handle('host:connect', () => bridge.connect());
  handle('host:set-project-creation', (input) => bridge.setProjectCreation(input));
  handle('host:settings', () => bridge.settings());
  handle('host:set-keep-awake', (input) => bridge.setKeepAwake(input));
  handle('host:set-start-at-sign-in', (input) => bridge.setStartAtSignIn(input));
  handle('host:take-request', () => bridge.takeRequest());
  handle('host:removal-info', () => bridge.removalInfo());
  handle('host:remove', (input) => bridge.removeHosting(input));
  handle('host:take-up', (input) => bridge.takeUp(input ?? undefined));
  const restoreCheck = async () => {
    if (await backups.controller.config().catch(() => null)) return { needsTerms: false, blocked: null };
    const found = await bridge.check();
    const short = found.freeBytes !== null && found.freeBytes < found.requiredBytes;
    return { needsTerms: true, blocked: found.blocked ?? (short ? ('not_enough_space' as const) : null) };
  };
  const calls = createBackupCalls<WebContents>({ backups, pickFolder, pickKeyFile, keyFile, restoreCheck, log });
  for (const [channel, call] of Object.entries(calls)) {
    // Not before what is on disk has been read, which a restore would otherwise run beside.
    handle(channel, async (input, from) => (await bridge.state(), call(input, from)));
  }
  bridge.onRequest(() => send('host:request'));
  bridge.onChange((view) => send('host:changed', view));
  backups.onActivity(() => send('host:backup-changed', backups.activity()));

  // Only after the windows have closed, so a quit that the unsaved-changes question stopped never
  // gets here. Past the wait the server ends with the app (its channel closes), and the next start
  // takes over the database.
  const hold = createQuitHold({
    ...options.updates,
    shutdown: () => bridge.shutdown(),
    quit: () => app.quit(),
    relaunch: (args) => app.relaunch({ args }),
    log: (outcome) => log('quit', outcome),
  });
  app.on('second-instance', (_event, argv, workingDirectory, data) => {
    // The installer's request (startup.ts) is not something to open again after a quit.
    if (asksToStop(data)) return;
    hold.secondInstance(
      argv.slice(1).map((arg) => {
        const file = path.resolve(workingDirectory, arg);
        return !arg.startsWith('-') && existsSync(file) ? file : arg;
      }),
    );
  });
  app.on('will-quit', (event) => hold.willQuit(event));
  return bridge;
}
