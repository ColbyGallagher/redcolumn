import { contextBridge, ipcRenderer, webUtils } from 'electron';

import type { ManagedPolicy } from './policy';

const info = ipcRenderer.sendSync('desktop:info') as { nativeFiles: boolean; printMode: 'viewer' | 'verb' | 'images'; policy: ManagedPolicy; emailDraft: boolean; systemLocale: string; hosting: boolean };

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
  // A new email with this PDF attached (email-draft.ts); only where the main process offers it.
  ...(info.emailDraft ? { emailDraft: (bytes: Uint8Array, fileName: string, subject: string) => call<void>('email:draft', bytes, fileName, subject) } : {}),
  tokenForFile(file: File) {
    try {
      const filePath = webUtils.getPathForFile(file);
      if (!filePath) return Promise.resolve(null);
      return call<string | null>('paths:register-dropped', filePath);
    } catch {
      return Promise.resolve(null);
    }
  },
  // Pages dragged out to the file manager: Windows uses a virtual-file async OLE drag when
  // available; macOS, Linux, and fallback write a temp file and start Electron's drag.
  dragOut: {
    prepare: (name: string, data: Uint8Array) => call<string | null>('dragout:prepare', name, data),
    start: (id: string) => ipcRenderer.send('dragout:start', id),
    startVirtual: (name: string) => call<string | null>('dragout:start-virtual', name),
    finishVirtual: (id: string, data: Uint8Array) => call<boolean>('dragout:finish-virtual', id, data),
    failVirtual: (id: string) => call<boolean>('dragout:fail-virtual', id),
    cancelVirtual: (id: string) => call<boolean>('dragout:cancel-virtual', id),
    onVirtualEvent(cb: (event: { id: string; type: 'drag-ended' | 'end-operation' | 'finished'; result?: 'dropped' | 'cancelled' | 'error'; asyncStarted?: boolean; droppedOnSelf?: boolean; ok?: boolean }) => void) {
      const listener = (_event: unknown, payload: { id: string; type: 'drag-ended' | 'end-operation' | 'finished'; result?: 'dropped' | 'cancelled' | 'error'; asyncStarted?: boolean; droppedOnSelf?: boolean; ok?: boolean }) => cb(payload);
      ipcRenderer.on('dragout:virtual-event', listener);
      return () => unsubscribe('dragout:virtual-event', listener as (...args: unknown[]) => void);
    },
    isOwn(file: File) {
      try {
        const filePath = webUtils.getPathForFile(file);
        return ipcRenderer.sendSync('dragout:is-own', filePath || '', file.name) === true;
      } catch {
        return false;
      }
    },
  },
  pickOpen: (kind?: 'document' | 'image' | 'any') => call('paths:pick-open', kind),
  pickSave: (suggestedName: string) => call('paths:pick-save', suggestedName),
  readToken: async (token: string) => new Uint8Array(await call<Uint8Array>('paths:read', token)),
  writeToken: (token: string, data: Uint8Array) => call('paths:write', token, data),
  showInFolder: (token: string) => call('paths:show', token),
  revealFile: (token: string) => call<boolean>('file:reveal', token),
  copyFilePath: (token: string) => call<boolean>('file:copy-path', token),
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
    remove: (server: string) => call('servers:remove', server),
    select: (server: string | null) => call('servers:select', server),
    signIn: (server: string) => call('servers:sign-in', server),
    signInDirect: (server: string, email: string, password: string) => call('servers:sign-in-direct', server, email, password),
    signInCode: (server: string, challengeToken: string, code: string) => call('servers:sign-in-code', server, challengeToken, code),
    signOut: (server: string) => call('servers:sign-out', server),
    locate: (server: string) => call('servers:locate', server),
    identify: (server: string) => call('servers:identify', server),
    accessToken: (server: string, forceRefresh?: boolean) => call('servers:access-token', server, forceRefresh === true),
    reload: () => call('servers:reload'),
  },
  // Hosting a server on this computer (host/bridge.ts). Absent unless this run offers it.
  ...(info.hosting
    ? {
        host: {
          state: () => call('host:state'),
          network: () => call('host:network'),
          allowNetwork: () => call('host:allow-network'),
          onlyThisComputer: () => call('host:only-this-computer'),
          copyItDetails: () => call('host:copy-it-details'),
          onChange(cb: (state: unknown) => void) {
            const listener = (_event: unknown, state: unknown) => cb(state);
            ipcRenderer.on('host:changed', listener);
            return () => unsubscribe('host:changed', listener as (...args: unknown[]) => void);
          },
          check: () => call('host:check'),
          setUp: (input: unknown) => call('host:set-up', input),
          start: (input: unknown) => call('host:start', input),
          accountState: () => call('host:account-state'),
          signIn: (input: unknown) => call('host:sign-in', input),
          signInCode: (code: unknown) => call('host:sign-in-code', code),
          accounts: () => call('host:accounts'),
          resetPassword: (input: unknown) => call('host:reset-password', input),
          stop: () => call('host:stop'),
          retry: () => call('host:retry'),
          openLogs: () => call('host:open-logs'),
          connect: () => call('host:connect'),
          setProjectCreation: (value: unknown) => call('host:set-project-creation', value),
          settings: () => call('host:settings'),
          setKeepAwake: (on: boolean) => call('host:set-keep-awake', on),
          setStartAtSignIn: (on: boolean) => call('host:set-start-at-sign-in', on),
          takeRequest: () => call('host:take-request'),
          removalInfo: () => call('host:removal-info'),
          removeHosting: (input: unknown) => call('host:remove', input),
          takeUp: (input: unknown) => call('host:take-up', input),
          // Backups and restores (host/backup-calls.ts). The folders are picked in the main process.
          backupStatus: () => call('host:backup-status'),
          onBackupChange(cb: (activity: unknown) => void) {
            const listener = (_event: unknown, activity: unknown) => cb(activity);
            ipcRenderer.on('host:backup-changed', listener);
            return () => unsubscribe('host:backup-changed', listener as (...args: unknown[]) => void);
          },
          chooseBackupFolder: () => call('host:backup-choose-folder'),
          useBackupFolder: (choices?: unknown) => call('host:backup-use-folder', choices),
          recoveryKey: () => call('host:backup-recovery-key'),
          confirmRecoveryKey: (lastGroup: string) => call('host:backup-confirm-recovery-key', lastGroup),
          saveRecoveryKey: () => call('host:backup-save-recovery-key'),
          decideBackups: (names: string[]) => call('host:backup-decide', names),
          removeBackup: (name: string) => call('host:backup-remove', name),
          backUpNow: () => call('host:backup-now'),
          checkBackups: () => call('host:backup-check'),
          cancelBackupCheck: () => call('host:backup-cancel-check'),
          listBackups: () => call('host:backup-list'),
          acceptLeftOut: (files: unknown) => call('host:backup-accept-left-out', files),
          chooseRestoreFolder: () => call('host:restore-choose-folder'),
          restorableBackups: (recoveryKey: string) => call('host:restore-list', recoveryKey),
          restore: (input: unknown) => call('host:restore', input),
          cancelRestore: () => call('host:restore-cancel'),
          finishRestore: () => call('host:restore-finish'),
          restoreChoices: () => call('host:restore-choices'),
          chooseRestore: (id: string) => call('host:restore-choose', id),
          restoreOutcome: () => call('host:restore-outcome'),
          clearRestoreOutcome: () => call('host:restore-outcome-seen'),
          setAsideWorkspaces: () => call('host:set-aside'),
          putBackWorkspace: (id: string) => call('host:set-aside-put-back', id),
          deleteSetAsideWorkspace: (id: string, loseKey?: boolean) => call('host:set-aside-delete', { id, loseKey }),
          onRequest(cb: () => void) {
            const listener = () => cb();
            ipcRenderer.on('host:request', listener);
            return () => unsubscribe('host:request', listener as (...args: unknown[]) => void);
          },
        },
      }
    : {}),
  join: {
    state: () => call('join:state'),
    read: (text: string) => call('join:read', text),
    connect: () => call('join:connect'),
    create: (name: string, email: string, password: string) => call('join:create', name, email, password),
    signIn: (email: string, password: string) => call('join:sign-in', email, password),
    code: (code: string) => call('join:code', code),
    restart: () => call('join:restart'),
    save: () => call('join:save'),
    accept: () => call('join:accept'),
    cancel: () => call('join:cancel'),
    reload: () => call('join:reload'),
    onChange(cb: (view: unknown) => void) {
      const listener = (_event: unknown, view: unknown) => cb(view);
      ipcRenderer.on('join:changed', listener);
      return () => unsubscribe('join:changed', listener as (...args: unknown[]) => void);
    },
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
  setHoldsOnlyCopy: (on: boolean) => ipcRenderer.send('window:only-copy', on === true),
  // The system's regional format (Windows: Region › Regional format), for Number Format: Match the system.
  systemLocale: info.systemLocale,
  // Translations of the text the main process shows, sent once the page has chosen its language.
  setInterfaceStrings: (strings: Record<string, string>) => ipcRenderer.send('ui:strings', strings),
  // The hot folder's timing from Preferences (seconds); the main process keeps it within bounds.
  setHotFolderTiming: (timing: { settleSeconds: number; pollSeconds: number }) => ipcRenderer.send('hotFolder:timing', { settleSeconds: Number(timing?.settleSeconds), pollSeconds: Number(timing?.pollSeconds) }),
  setTitleBarSymbols: (color: string) => ipcRenderer.send('window:theme-symbols', color),
  onCloseRequest(cb: () => void) {
    const listener = () => cb();
    ipcRenderer.on('window:close-request', listener);
    return () => unsubscribe('window:close-request', listener);
  },
  closeWindow: () => ipcRenderer.send('window:close'),
  // Sync to Excel and Quantity Link on this computer (not where policy turns them off: the main
  // process has no handlers then). Filling in a client's register file needs Excel through COM on
  // Windows; elsewhere the page fills the copy in and saves it itself.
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
          ...(process.platform === 'win32' ? { fill: (sourceId: string, suggestedName: string, fill: unknown) => call('excel:fill', sourceId, suggestedName, fill) } : {}),
          open: (id: string) => call('excel:open', id),
          show: (id: string) => call('excel:show', id),
        },
      }
    : {}),
});
