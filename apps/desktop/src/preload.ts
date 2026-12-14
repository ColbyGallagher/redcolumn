import { contextBridge, ipcRenderer, webUtils } from 'electron';

import type { ManagedPolicy } from './policy';

const info = ipcRenderer.sendSync('desktop:info') as { nativeFiles: boolean; printMode: 'viewer' | 'verb' | 'images'; policy: ManagedPolicy; systemLocale: string };

function unsubscribe(channel: string, listener: (...args: unknown[]) => void) {
  ipcRenderer.removeListener(channel, listener);
  return;
}

/** invoke, with Electron's "Error invoking remote method 'x': Error: " prefix taken off the message. */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ''));
  }
}

// Windows: the window has no native title bar (see createWindow in main.ts), so the page lays its
// menu bar out in that strip. Runs before the page's scripts, and again on every reload.
if (process.platform === 'win32') window.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('titlebar-overlay'));
// macOS: the same strip, with the traffic lights at its left end. Full screen hides them, and the
// main process says when it does.
if (process.platform === 'darwin') {
  window.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('titlebar-mac'));
  ipcRenderer.on('window:fullscreen', (_event, on: unknown) => document.documentElement.classList.toggle('titlebar-fullscreen', on === true));
}

contextBridge.exposeInMainWorld('redcolumn', {
  isDesktop: true,
  platform: process.platform,
  nativeFiles: info.nativeFiles,
  printMode: info.printMode,
  // The organisation's policy (policy.ts), read by the main process at startup. The main process
  // enforces its switches itself; the page uses this copy to hide what is turned off.
  policy: info.policy,
  tokenForFile(file: File) {
    try {
      const filePath = webUtils.getPathForFile(file);
      if (!filePath) return Promise.resolve(null);
      return call<string | null>('paths:register-dropped', filePath);
    } catch {
      return Promise.resolve(null);
    }
  },
  pickOpen: (kind?: 'document' | 'image' | 'any') => call('paths:pick-open', kind),
  pickSave: (suggestedName: string) => call('paths:pick-save', suggestedName),
  readToken: async (token: string) => new Uint8Array(await call<Uint8Array>('paths:read', token)),
  writeToken: (token: string, data: Uint8Array) => call('paths:write', token, data),
  showInFolder: (token: string) => call('paths:show', token),
  revealFile: (token: string) => call<boolean>('file:reveal', token),
  tokenExists: (token: string) => call('paths:exists', token),
  forgetToken: (token: string) => call('paths:forget', token),
  takeLaunchFiles: () => call('launch:take'),
  onLaunchFiles(cb: (files: { token: string; name: string }[]) => void) {
    const listener = (_event: unknown, files: { token: string; name: string }[]) => cb(files);
    ipcRenderer.on('launch-files', listener);
    return () => unsubscribe('launch-files', listener as (...args: unknown[]) => void);
  },
  takeMarkupLinks: () => call('launch:take-links'),
  onMarkupLinks(cb: (links: { doc: string; markup: string; name: string }[]) => void) {
    const listener = (_event: unknown, links: { doc: string; markup: string; name: string }[]) => cb(links);
    ipcRenderer.on('launch-links', listener);
    return () => unsubscribe('launch-links', listener as (...args: unknown[]) => void);
  },
  stapler: {
    pickFiles: () => call('stapler:pick-files'),
    pickFolder: (includeSubfolders: boolean) => call('stapler:pick-folder', includeSubfolders === true),
    pickOutputDir: () => call('stapler:pick-output-dir'),
    writeOutput: (target: { kind: 'source'; sourceToken: string } | { kind: 'dir'; dirToken: string }, fileName: string, data: Uint8Array) =>
      call('stapler:write-output', target, fileName, data),
    takeLaunch: () => call('launch:take-stapler'),
    onLaunch(cb: (batches: { mode: 'combine' | 'convert'; files: { token: string; name: string; mtimeMs: number; size: number }[] }[]) => void) {
      const listener = (_event: unknown, batches: { mode: 'combine' | 'convert'; files: { token: string; name: string; mtimeMs: number; size: number }[] }[]) => cb(batches);
      ipcRenderer.on('launch-stapler', listener);
      return () => unsubscribe('launch-stapler', listener as (...args: unknown[]) => void);
    },
  },
  printPdf: (bytes: Uint8Array, settings?: unknown) => call('print:pdf', bytes, settings),
  beginPrint: () => call('print:begin'),
  addPrintPage: (job: string, bytes: Uint8Array, type: string, width: number, height: number) => call('print:page', job, bytes, type, width, height),
  finishPrint: (job: string, settings?: unknown) => call('print:finish', job, settings),
  listPrinters: () => call('print:printers'),
  printerProperties: (name: string) => call('print:properties', name),
  cancelPrint: (job: string) => call('print:cancel', job),
  checkForUpdates: () => call('update:check'),
  updateState: () => call('update:get'),
  installUpdate: () => call('update:install'),
  onUpdateState(cb: (state: unknown) => void) {
    const listener = (_event: unknown, state: unknown) => cb(state);
    ipcRenderer.on('update:state', listener);
    return () => unsubscribe('update:state', listener as (...args: unknown[]) => void);
  },
  microsoftToken: (clientId: string, tenant: string, scopes: string[], interactive: boolean) => call('auth:microsoft', clientId, tenant, scopes, interactive),
  graphRequest: (clientId: string, tenant: string, request: unknown) => call('graph:request', clientId, tenant, request),
  localDataKey: async () => new Uint8Array(await call<Uint8Array>('local:key')),
  folder: {
    pick: (purpose: 'create' | 'open' | 'session-create' | 'session-open') => call('folder:pick', purpose),
    list: (id: string) => call('folder:list', id),
    download: async (id: string) => new Uint8Array(await call<Uint8Array>('folder:download', id)),
    createFolder: (parent: string, name: string) => call('folder:create-folder', parent, name),
    createFile: (folder: string, name: string, body: Uint8Array, props: Record<string, string>) => call('folder:create-file', folder, name, body, props),
    updateContent: (id: string, body: Uint8Array) => call('folder:update', id, body),
    updateProperties: (id: string, props: Record<string, string>) => call('folder:props', id, props),
    remove: (id: string) => call('folder:remove', id),
    ownedByMe: (id: string) => call('folder:owned', id),
    show: (id: string) => call('folder:show', id),
    removeSession: (id: string) => call('folder:remove-session', id),
  },
  pkiFetch: (url: string, body?: Uint8Array, type?: string) => call<Uint8Array>('pki:fetch', url, body, type),
  pkiRoots: () => call<string[]>('pki:roots'),
  pkiNetwork: () => call('pki:network'),
  setPkiNetwork: (settings: unknown) => call('pki:set-network', settings),
  fonts: {
    list: () => call('fonts:list'),
    read: async (id: string) => new Uint8Array(await call<Uint8Array>('fonts:read', id)),
  },
  revuSettings: {
    scan: () => call('revu:scan'),
    read: async (id: string) => new Uint8Array(await call<Uint8Array>('revu:read', id)),
  },
  tokens: {
    modules: () => call('token:modules'),
    addModule: () => call('token:add-module'),
    removeModule: (id: string) => call('token:remove-module', id),
    certificates: () => call('token:certificates'),
    sign: async (ref: string, hash: string, data: Uint8Array, pin: string | null) => new Uint8Array(await call<Uint8Array>('token:sign', ref, hash, data, pin)),
  },
  microsoftAccount: (clientId: string) => call('auth:microsoft-account', clientId),
  signOut: (provider: 'microsoft') => call('auth:sign-out', provider),
  servers: {
    list: () => call('servers:list'),
    add: (origin: string) => call('servers:add', origin),
    remove: (origin: string) => call('servers:remove', origin),
    select: (origin: string | null) => call('servers:select', origin),
    signIn: (origin: string) => call('servers:sign-in', origin),
    signOut: (origin: string) => call('servers:sign-out', origin),
    accessToken: (origin: string, forceRefresh?: boolean) => call('servers:access-token', origin, forceRefresh === true),
    reload: () => call('servers:reload'),
  },
  // The Chat panel's services (chat-providers/ipc.ts): the main process keeps every key and token and
  // makes each call. Chunks of a reply arrive tagged with the request's id until the call resolves with its status.
  chat: {
    account: (provider: string) => call('chat:account', provider),
    connect: (provider: string, values: Record<string, string>) => call('chat:connect', provider, values),
    browse: (provider: string, values: Record<string, string>) => call('chat:browse', provider, values),
    signOut: (provider: string) => call('chat:sign-out', provider),
    request: async (provider: string, id: string, path: string, body: unknown, onChunk: (text: string) => void) => {
      const listener = (_event: unknown, from: unknown, text: unknown) => {
        if (from === id && typeof text === 'string') onChunk(text);
      };
      ipcRenderer.on('chat:chunk', listener);
      try {
        return await call('chat:request', provider, id, path, body);
      } finally {
        unsubscribe('chat:chunk', listener as (...args: unknown[]) => void);
      }
    },
    cancel: (provider: string, id: string) => ipcRenderer.send('chat:cancel', provider, id),
  },
  assistantInfo: () => call('assistant:get'),
  setAssistantEnabled: (on: boolean) => call('assistant:set', on),
  onAssistantCall(cb: (call: { id: string; method: string; params: unknown }) => void) {
    const listener = (_event: unknown, call: { id: string; method: string; params: unknown }) => cb(call);
    ipcRenderer.on('assistant:call', listener);
    return () => unsubscribe('assistant:call', listener as (...args: unknown[]) => void);
  },
  replyAssistant: (id: string, body: { result?: unknown; error?: string }) => ipcRenderer.send('assistant:result', { id, ...body }),
  detachDocument: (token: string, name: string, contents: Uint8Array | null, dirty: boolean) => call<boolean>('window:detach', token, name, contents, dirty),
  takeTransfer: async (id: string) => {
    const bytes = await call<Uint8Array | null>('window:take-transfer', id);
    return bytes ? new Uint8Array(bytes) : null;
  },
  setUnsavedChanges: (on: boolean) => ipcRenderer.send('window:unsaved', on === true),
  // The system's regional format (Windows: Region › Regional format), for Number Format: Match the system.
  systemLocale: info.systemLocale,
  // Translations of the text the main process shows, sent once the page has chosen its language.
  setInterfaceStrings: (strings: Record<string, string>) => ipcRenderer.send('ui:strings', strings),
  setTitleBarSymbols: (color: string) => ipcRenderer.send('window:theme-symbols', color),
  // The hot folder's timing from Preferences (seconds); the main process keeps it within bounds.
  setHotFolderTiming: (timing: { settleSeconds: number; pollSeconds: number }) => ipcRenderer.send('hotFolder:timing', { settleSeconds: Number(timing?.settleSeconds), pollSeconds: Number(timing?.pollSeconds) }),
  onCloseRequest(cb: () => void) {
    const listener = () => cb();
    ipcRenderer.on('window:close-request', listener);
    return () => unsubscribe('window:close-request', listener);
  },
  closeWindow: () => ipcRenderer.send('window:close'),
  // Sync to Excel and Quantity Link on this computer (not where policy turns them off: the main
  // process has no handlers then). Filling in a client's register file needs Excel through COM on
  // Windows; elsewhere the page fills the copy in itself and it is saved (`saveCopy`).
  ...(!info.policy.disableExcelSync
    ? {
        excel: {
          pick: (suggestedName: string) => call('excel:pick', suggestedName),
          write: (id: string, xlsx: Uint8Array, table: (string | number)[][], extra?: { name: string; table: (string | number)[][] }[], live?: unknown) => call('excel:write', id, xlsx, table, extra, live),
          read: (id: string) => call('excel:read', id),
          pickSource: () => call('excel:pick-source'),
          readSource: (id: string) => call('excel:read-source', id),
          pickExisting: () => call('excel:pick-existing'),
          setCells: (id: string, cells: unknown) => call('excel:set-cells', id, cells),
          replace: (id: string, data: Uint8Array, base: string) => call('excel:replace', id, data, base),
          ...(process.platform === 'win32'
            ? { fill: (sourceId: string, suggestedName: string, fill: unknown) => call('excel:fill', sourceId, suggestedName, fill) }
            : { saveCopy: (sourceId: string, suggestedName: string, data: Uint8Array) => call('excel:save-copy', sourceId, suggestedName, data) }),
          open: (id: string) => call('excel:open', id),
          show: (id: string) => call('excel:show', id),
        },
      }
    : {}),
});
