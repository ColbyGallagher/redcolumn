// The Electron side of hosting: makes the controller when this run offers hosting (offer.ts), answers
// the page's `host:` channels and stops the server before the app quits. Everything it decides is in
// bridge.ts.
import { app, ipcMain, net, safeStorage, shell, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromApp } from '../paths';
import { HostBridge } from './bridge';
import { POSTGRES_PACKAGE } from './component';
import { electronDownloadFetch, type NetRequestLike } from './download';
import { HostController } from './controller';
import { hostOffer } from './offer';
import { createHostParts } from './parts';
import { checkDataFolder } from './windows';
import { hostPaths } from './config';

export interface HostIpcOptions {
  /** A smoke run hosts nothing. */
  smoke: boolean;
  /** The app's own windows: the only pages that are answered or told of changes. */
  windows: () => Iterable<WebContents>;
}

/** Whether hosting is offered. When it is not, nothing is registered or created. */
export function registerHostIpc(options: HostIpcOptions): boolean {
  if (options.smoke) return false;
  const folders = hostOffer({
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    env: process.env,
    resourcesPath: process.resourcesPath,
    appDir: path.join(__dirname, '..'),
    exists: existsSync,
  });
  if (!folders) return false;

  const { localAppData, pgBinDir } = folders;
  const paths = hostPaths(localAppData);
  const log = (event: string, code?: string) => console.log(`host: ${event}${code ? ` ${code}` : ''}`);
  const parts = createHostParts({
    localAppData,
    nodePath: folders.nodePath,
    hostDir: folders.hostDir,
    cipher: safeStorage,
    fetch: electronDownloadFetch((request) => net.request(request) as unknown as NetRequestLike),
  });
  if (pgBinDir) {
    parts.install = async () => pgBinDir;
    parts.installed = async () => pgBinDir;
  }
  const controller = new HostController(parts, {
    // There are no backups yet, so a database that needs migrating is left exactly as it is
    // (`update_backup_failed`).
    beforeMigrate: async () => {
      throw new Error('no backup before migrating yet');
    },
    log,
  });
  const bridge = new HostBridge({
    controller,
    checkFolder: () => checkDataFolder(paths.root),
    async openLogs() {
      await fs.mkdir(paths.logs, { recursive: true });
      if (await shell.openPath(paths.logs)) throw new Error('not opened');
    },
    computerName: os.hostname(),
    downloadBytes: POSTGRES_PACKAGE.size,
    log,
  });

  const isOurs = (event: IpcMainInvokeEvent) => [...options.windows()].includes(event.sender) && fromApp(event);
  const handle = (channel: string, fn: (input: unknown) => unknown) => {
    ipcMain.handle(channel, (event, input: unknown) => {
      if (!isOurs(event)) throw new Error('Denied');
      return fn(input);
    });
  };
  handle('host:state', () => bridge.state());
  handle('host:check', () => bridge.check());
  handle('host:set-up', (input) => bridge.setUp(input));
  handle('host:start', () => bridge.start());
  handle('host:stop', () => bridge.stop());
  handle('host:retry', () => bridge.retry());
  handle('host:open-logs', () => bridge.openLogs());
  bridge.onChange((view) => {
    for (const contents of options.windows()) if (!contents.isDestroyed()) contents.send('host:changed', view);
  });

  // will-quit: the windows have closed, so a quit that the unsaved-changes question stopped never
  // gets here. The quit is held until the server and the database have stopped, or the wait is up.
  // Past that the server ends with the app (its channel closes), and the next start takes over the
  // database.
  let stopped = false;
  let stopping = false;
  app.on('will-quit', (event) => {
    if (stopped) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    void bridge.shutdown().then((outcome) => {
      if (outcome !== 'stopped') log('quit', outcome);
      stopped = true;
      app.quit();
    });
  });
  return true;
}
