import { existsSync } from 'node:fs';
import path from 'node:path';
import { OsStore } from './osStore';
import { TokenService } from './token';
import { serveTokens } from './token-ipc';

/**
 * The card service: an Electron utility process the main process starts (main.ts, TokenClient).
 * It loads the PKCS#11 drivers and talks to the cards (and to the system's own store of IDs,
 * osStore.ts), so a call that blocks (a PIN typed on the reader's own keypad, or the system asking
 * to allow a key) or a driver that crashes holds up only this process, never the windows.
 */
const parent = process.parentPort;

serveTokens(
  async (hello) => {
    const storeFile = (hello as { storeFile?: unknown })?.storeFile;
    if (typeof storeFile !== 'string' || !path.isAbsolute(storeFile)) throw new Error('The card service was not told where its drivers are kept.');
    // Only the main process names the program; it is used only if it is there.
    const helper = (hello as { keychainHelper?: unknown })?.keychainHelper;
    const keychainHelper = typeof helper === 'string' && path.isAbsolute(helper) && existsSync(helper) ? helper : null;
    const service = new TokenService(storeFile, undefined, new OsStore({ platform: process.platform, helper: keychainHelper }));
    await service.restore();
    return service;
  },
  { post: (message) => parent.postMessage(message), onMessage: (listener) => void parent.on('message', ({ data }) => listener(data)) },
);
