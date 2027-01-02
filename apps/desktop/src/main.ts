import { loadStrings, saveStrings, setStrings, t } from './i18n';
import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, net, safeStorage, screen, session, shell, utilityProcess, type WebContents } from 'electron';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { assistantNodePath, mcpLaunch } from './assistant/argv';
import { endpointFile } from './assistant/endpoint';
import { askPage, cancelAssistantCalls, takeAssistantResult } from './assistant/page';
import { AssistantService } from './assistant/service';
import { DesktopAuth } from './auth';
import { registerDragOut } from './dragOut';
import { GraphBroker, type GraphRequest } from './graph';
import { registerHostIpc } from './host/ipc';
import { installerHooks, questionPending } from './host/lifecycle';
import { hostLifecycle } from './host/lifecycleGlue';
import { createLoginItem, HOSTING_ARG, startPlan } from './host/startup';
import { FolderStore } from './folderDrive';
import { checkCells, checkFill, checkLive, checkSheets, checkTable, EXCEL_NEEDS, fillWorkbook, loadExcelLinks, readSource, readWorkbookNow, replaceWorkbook, setCellsNow, writeWorkbook } from './excel';
import { COMBINABLE_EXTENSIONS, PathAllowlist } from './allowlist';
import { OutputDirAllowlist, scanStaplerFolder, statStaplerFiles, writeStaplerOutput, type StaplerOutputTarget } from './stapler';
import { NATIVE_OPEN_SAVE, PRINT_MODE } from './capabilities';
import { DEV_ORIGIN, isDev } from './dev';
import { isAppOrigin } from './navigation';
import { openIntoWindow } from './open-file';
import { installRestrictedPaths } from './restrictedPaths';
import { captureOpenFiles, joinLinks, LaunchQueue, type LaunchItem } from './launch';
import { isJoinLink, redactJoinLinks } from './joinLink';
import { JoinFlow } from './join';
import { reloadPages } from './reload';
import { JoinPages } from './joinPages';
import { LINK_SCHEME } from './links';
import { createCertificateVerifier, PinStore } from './pins';
import { fromApp, persistAllowlist, registerPathIpc, rememberDir, restoreAllowlist, restoreLastDir, startDir } from './paths';
import { SystemFonts, systemFontDirs } from './fonts';
import { RevuSettings, revuSettingsRoot } from './revuSettings';
import { copyPathByToken, revealFileByToken } from './reveal';
import { DEFAULT_NETWORK, parsePkiNetwork, pkiNetworkStore, pkiRequest, proxyConfig, routedTransport, type PkiNetwork } from './pki';
import { electronTransport, ProxySessions } from './pki-net';
import { writeAtomic } from './atomic';
import { TokenClient } from './token-ipc';
import { addImagePage, beginImagePrint, cancelImagePrint, finishImagePrint, listPrinters, printBytes, printPdfDirect, printPdfFile, printerProperties } from './print';
import { registerAppProtocol } from './protocol';
import { harden, installMenu, installPermissions } from './security';
import { DesktopServers } from './servers';
import { isSmokeRun, lockHeldMessage, smokeUserData } from './smoke';
import { checkHotFolderTiming, HotFolder } from './hot-folder';
import { convertOfficeBeside, findSoffice, isOfficeFile, officeArguments, officeFailureText, showOnce, stopOfficeConversions, type OfficeResult } from './office';
import { pdfArguments, printArguments, staplerArguments, type PrintLaunchArgs } from './pdf-args';
import { installPdfService, pdfServiceApp } from './pdf-service';
import { createUpdater } from './updater';
import { quickActionsApp, refreshQuickActions } from './finder-actions';
import { blockedRequests, describePolicy, failedPolicy, loadPolicy, type ManagedPolicy } from './policy';
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, WindowStateStore, type SavedWindowState } from './window-state';

const openFiles = captureOpenFiles();
const allowlist = new PathAllowlist();
/** The window files opened from outside the app (Explorer, the command line) go to: the one last in front. */
const focusedLaunches = () => (mainWindow ? windows.get(mainWindow.webContents)?.launches : undefined) ?? [...windows.values()][0]?.launches;
/** Files named before any window exists wait here for the first one. */
const waitingArgv: string[][] = [];
const noteArgv = (argv: readonly string[]) => {
  // Word, Excel and PowerPoint files open once LibreOffice has converted them to PDF.
  if (!staplerArguments(argv)) {
    const office = officeArguments(argv);
    if (office.length) void openOfficeFiles(office);
  }
  // A Finder Quick Action while every window is closed (macOS keeps the app running) needs one.
  if (appStarted && !quitting && !focusedLaunches() && staplerArguments(argv)?.files.length) createWindow();
  const queue = focusedLaunches();
  if (queue) queue.noteArgv(argv);
  // Without its join links, which hold a token and already wait in `joinLinks`.
  else waitingArgv.push(argv.filter((a) => !isJoinLink(a)));
};
/** True once the first window has been made: from then on a file goes to a window, or to a new one when all were closed. */
let appStarted = false;
/** Set once the servers are loaded, before the first window. */
let joinPages: JoinPages | null = null;
/**
 * Opens a file this app made or took in (a converted PDF, a hot-folder file). With every window
 * closed (macOS keeps the app running) it opens a new window for it; queued by noteArgv it would
 * wait for a window that is not coming.
 */
function openInApp(file: string) {
  if (!pdfArguments([file]).length) return;
  if (appStarted) openIntoWindow(focusedLaunches, () => createWindow(), () => quitting, file);
  else noteArgv([file]);
}
/**
 * Converts office files to PDFs beside them and opens those. Without LibreOffice it says where to
 * get it; a conversion that fails says so (in words with no file path in them).
 */
async function openOfficeFiles(files: readonly string[]) {
  for (const file of files) {
    // Looked for each time: LibreOffice may have been installed since the last file.
    const result = await convertOfficeBeside(path.resolve(file), findSoffice());
    if (result.ok) openInApp(result.pdf);
    else if (await officeFailed(file, result)) return;
  }
}

/** The "install LibreOffice" question: one at a time, and not again for the rest of the same batch of files. */
const askToInstallLibreOffice = showOnce(async () => {
  const choice = await dialog.showMessageBox({
    type: 'info',
    message: t('Word, Excel and PowerPoint files open in redcolumn once LibreOffice is installed.'),
    detail: t('redcolumn uses LibreOffice (free) on this computer to turn them into PDFs. Nothing is uploaded. Install it, then open the file again.'),
    buttons: [t('Get LibreOffice'), t('OK')],
    defaultId: 1,
  });
  if (choice.response === 0) void shell.openExternal('https://www.libreoffice.org/download/download-libreoffice/');
}, 10_000);

/** Tells the person why an office file did not open. True when LibreOffice is missing (no use trying the rest). */
async function officeFailed(file: string, result: Exclude<OfficeResult, { ok: true }>): Promise<boolean> {
  if (result.reason === 'not-installed') {
    await askToInstallLibreOffice();
    return true;
  }
  // The technical detail (it can hold local paths, LibreOffice's own output) goes to the log; the person gets words with no path in them.
  console.warn(`Office file not converted (${result.reason}, ${result.problem ?? 'unknown'}): ${path.basename(file)}: ${result.detail ?? ''}`);
  dialog.showErrorBox(t('This file could not be converted to PDF'), `${path.basename(file)}\n${officeFailureText(result)}`);
  return false;
}

/** Contents of documents moved between windows, until the receiving page collects them. */
const transfers = new Map<string, Uint8Array>();
/** The app window that last had focus: where dialogs and assistant calls go. */
let mainWindow: BrowserWindow | null = null;
/** Each app window's own state. A tab dragged out of a window opens another. */
interface WindowState {
  win: BrowserWindow;
  /** The page has documents with unsaved changes (it reports this as they change). */
  unsaved: boolean;
  /** The page holds changes that are nowhere else, so it must not be loaded again. */
  holdsOnlyCopy: boolean;
  /** The page dealt with its unsaved changes, so the next close goes ahead. */
  confirmed: boolean;
  /** The page stopped answering, so it is not asked about anything. */
  hung: boolean;
  /** The last close of the window was part of a quit, which confirming it goes on with. */
  closeQuits: boolean;
  launches: LaunchQueue;
}
const windows = new Map<Electron.WebContents, WindowState>();
const anyUnsaved = () => [...windows.values()].some((w) => w.unsaved);
/** A quit is under way, so a window that closes now closes as part of it. */
let quitting = false;
let windowStateStore: WindowStateStore | null = null;
/** Set where hosting is offered (host/lifecycleGlue.ts); everywhere else closing and quitting are untouched. */
let lifecycle: ReturnType<typeof hostLifecycle> | null = null;
/** The app was asked for again while it was still starting at sign-in, so it opens a window after all. */
let askedForWindow = false;
/** Made once the app is ready, unless policy turns updates off. */
let updater: ReturnType<typeof createUpdater> | null = null;
/** A start at sign-in came before hosting was made ready here. */
let askedToHost = false;
/** The app is ending: nothing opens a window any more. */
let leaving = false;
app.on('will-quit', () => (leaving = true));

// Certificate pinning (pins.ts) depends on these two, so they stay, and they must come before the app
// is ready. Over HTTP/2 Chromium reuses an open connection for another host name with the same address
// and port when the certificate lists that name, without calling the verify function: one pinned
// server could answer for another, or for an unpinned one. HTTP/3 (QUIC) shares connections the
// same way.
app.commandLine.appendSwitch('disable-http2');
app.commandLine.appendSwitch('disable-quic');

const smoke = isSmokeRun();
// Before the lock: the lock belongs to the user-data folder, and a smoke run must not share the person's.
if (smoke) app.setPath('userData', smokeUserData());

async function runHeadlessPrint(request: PrintLaunchArgs): Promise<boolean> {
  if (!request.files.length) return false;
  let ok = true;
  for (const file of request.files) {
    try {
      await printPdfFile(file, request.printer);
    } catch (err) {
      ok = false;
      console.error(`Print failed for ${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return ok;
}

const printLaunch = printArguments(process.argv);
if (printLaunch) {
  // Explorer `print` / `printto` shell verbs: print directly without opening a window or touching a running instance.
  void runHeadlessPrint(printLaunch).then(
    (ok) => app.exit(ok ? 0 : 1),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      app.exit(1);
    },
  );
} else if (!app.requestSingleInstanceLock()) {
  if (smoke) {
    console.error(lockHeldMessage(app.getPath('userData')));
    app.exit(1);
  } else app.quit();
} else {
  // The start command line's join link first: one a listener below brings is newer and replaces it.
  joinLinks.receive(process.argv);
  app.on('second-instance', (_event, argv) => {
    // Held while hosting stops, the app opens and converts nothing more: what this launch named is
    // kept (host/ipc.ts) for the start that follows.
    if (leaving) return;
    joinLinks.receive(argv);
    // The start at sign-in, come to an app opened by hand just before it: hosting is started, as
    // the person asked, and no window is raised. Where hosting is not offered it is any other start.
    if (argv.includes(HOSTING_ARG) && !(appStarted && !lifecycle)) {
      if (lifecycle) void lifecycle.startIfStopped();
      else askedToHost = true;
      return;
    }
    // Hosting with no window: what was asked for gets one, made before the files named are noted.
    const reopen = appStarted && !leaving && !windows.size && !!lifecycle?.background();
    if (reopen) createWindow();
    else if (!appStarted) askedForWindow = true;
    noteArgv(argv);
    if (!reopen) focusWindow();
  });
  // macOS hands a clicked comment link to the running app (or the starting one) as an event.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    joinLinks.receive([url]);
    noteArgv([url]);
  });
  // Managed policy (policy.ts) is read while Electron starts, and everything below waits for it.
  // The e2e suite adds a policy file of its own; a further file can only restrict more.
  const policyLoad = loadPolicy({ extraFile: process.env.RECOLUMN_E2E === '1' ? process.env.RECOLUMN_POLICY_FILE : undefined }).catch(failedPolicy);
  void app.whenReady().then(() => start(policyLoad));
}

/** The window last in front, brought up. */
function focusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function start(policyLoad: Promise<ManagedPolicy>) {
  const policy = await policyLoad;
  console.log(describePolicy(policy));
  for (const problem of policy.problems) console.warn(`Managed policy: ${problem}`);
  /** The message a refused call gives; the page hides what policy turns off, so it should never be seen. */
  const managed = (what: string) => new Error(`${what} is turned off by your organisation.`);
  // Before any window or request: Chromium keeps a certificate's answer for half an hour. A host
  // without a pin is checked as if this were not set (pins.ts).
  const pins = new PinStore();
  session.defaultSession.setCertificateVerifyProc(createCertificateVerifier(pins));
  const servers = new DesktopServers({
    dir: app.getPath('userData'),
    policy,
    cipher: safeStorage,
    openExternal: (url) => shell.openExternal(url),
    pins,
    hostedFetch: (input, init) => net.fetch(String(input), init),
  });
  await servers.load();
  joinPages = new JoinPages(new JoinFlow(servers, os.hostname()));
  registerAppProtocol(() => servers.allowedOrigins());
  const blocked = blockedRequests(policy);
  if (blocked.length) session.defaultSession.webRequest.onBeforeRequest({ urls: blocked }, (_details, callback) => callback({ cancel: true }));
  // Links to a comment (redcolumn://markup?…, see links.ts) open this app. Only the installed app
  // registers: a development or test run must not take the links over.
  if (app.isPackaged && !smoke && process.env.RECOLUMN_E2E !== '1') app.setAsDefaultProtocolClient(LINK_SCHEME);
  installMenu();
  installPermissions(session.defaultSession);
  // Every window uses this session.
  installRestrictedPaths<WebContents, BrowserWindow>(session.defaultSession, {
    fromApp: (origin) => isAppOrigin(origin, isDev()),
    windowOf: (contents) => BrowserWindow.fromWebContents(contents),
    gone: (win) => win.isDestroyed(),
    ask: (win, options) => dialog.showMessageBox(win, options),
  });
  const allowFile = path.join(app.getPath('userData'), 'path-allowlist.json');
  await restoreAllowlist(allowlist, allowFile);
  let saving = false;
  let dirty = false;
  const flush = () => {
    if (saving || !dirty) return;
    dirty = false;
    saving = true;
    void persistAllowlist(allowlist, allowFile).finally(() => {
      saving = false;
      flush();
    });
  };
  allowlist.onChange = () => {
    dirty = true;
    flush();
  };
  const auth = new DesktopAuth(app.getPath('userData'));

  // Hosting a server on this computer (host/ipc.ts). Off in released builds.
  const hosting = registerHostIpc({
    smoke,
    servers,
    windows: () => windows.keys(),
    updates: installerHooks(() => updater),
  });
  // Started by the login item (host/startup.ts). Where hosting is no longer offered, nothing stays behind.
  const plan = startPlan(process.argv, !!hosting);
  const loginItem = createLoginItem(app, app.isPackaged && !smoke);
  const forgetLoginItem = () => {
    if (process.platform === 'win32') loginItem.write(false);
  };
  if (plan === 'nothing') {
    forgetLoginItem();
    app.quit();
    return;
  }
  // For text shown with no window yet, the language of the last one.
  const stringsFile = path.join(app.getPath('userData'), 'ui-strings.json');
  if (hosting) {
    await loadStrings(stringsFile);
    lifecycle = hostLifecycle(hosting, {
      pending: () => questionPending(windows.values()),
      windows: () => windows.size,
      front: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      open: () => (windows.size ? focusWindow() : void createWindow()),
      cancelled: () => {
        quitting = false;
        // The next close asks about unsaved changes again.
        for (const state of windows.values()) state.confirmed = false;
      },
      ending: () => updater?.holdInstallOnQuit(),
    });
    if (askedToHost) void lifecycle.startIfStopped();
    void lifecycle.resumeAfterUpdate().catch(() => undefined);
  }
  ipcMain.on('desktop:info', (event) => {
    event.returnValue = { nativeFiles: NATIVE_OPEN_SAVE, printMode: PRINT_MODE, policy, systemLocale: app.getSystemLocale(), hosting: !!hosting };
  });
  await restoreLastDir(path.join(app.getPath('userData'), 'last-dir.json'));
  windowStateStore = new WindowStateStore(path.join(app.getPath('userData'), 'window-state.json'));
  await windowStateStore.load();
  registerPathIpc(allowlist, (contents) => windows.get(contents)?.launches ?? null, () => mainWindow);
  ipcMain.handle('file:reveal', async (event, token: unknown): Promise<boolean> => {
    if (!windows.has(event.sender) || !fromApp(event)) return false;
    return revealFileByToken(allowlist, token, (resolvedPath) => shell.showItemInFolder(resolvedPath));
  });
  ipcMain.handle('file:copy-path', async (event, token: unknown): Promise<boolean> => {
    if (!windows.has(event.sender) || !fromApp(event)) return false;
    return copyPathByToken(allowlist, token, (resolvedPath) => clipboard.writeText(resolvedPath));
  });
  // Pages dragged out of the Thumbnails panel (dragOut.ts).
  const removeDragOuts = registerDragOut({
    ipc: ipcMain,
    allowed: (event) => windows.has(event.sender) && fromApp(event),
    icon: async (file) => {
      const found = await app.getFileIcon(file).catch(() => null);
      // startDrag does nothing with an empty picture.
      return found && !found.isEmpty() ? found : nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4, 128), { width: 32, height: 32 });
    },
  });
  app.on('will-quit', removeDragOuts);
  // Every handler below answers the app's own page only: not help windows, not blob previews.
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!windows.has(event.sender) || !fromApp(event)) throw new Error('Denied');
      return fn(...args);
    });
  };
  handle('print:pdf', async (bytes, settings) => {
    if (!(bytes instanceof Uint8Array)) throw new Error('Nothing to print.');
    if (settings !== undefined) {
      await printPdfDirect(bytes, settings);
      return;
    }
    await printBytes(bytes, 'verb');
  });
  handle('print:begin', () => beginImagePrint());
  handle('print:page', (job, bytes, type, width, height) => {
    if (typeof job !== 'string' || !(bytes instanceof Uint8Array) || typeof type !== 'string' || typeof width !== 'number' || typeof height !== 'number') throw new Error('That page cannot be printed.');
    return addImagePage(job, bytes, type, width, height);
  });
  handle('print:finish', (job, settings) => {
    if (typeof job !== 'string') throw new Error('That print job has ended.');
    return finishImagePrint(job, settings);
  });
  handle('print:printers', () => listPrinters());
  handle('print:properties', (name) => {
    if (typeof name !== 'string') throw new Error('That printer is not available.');
    return printerProperties(name);
  });
  handle('print:cancel', (job) => {
    if (typeof job === 'string') return cancelImagePrint(job);
  });
  // Updates: checked at every launch, and the page shows the state in its header bar. Under a
  // policy that turns them off nothing is checked or downloaded: the updater is never made.
  // While hosting, an update starts its installer only after the server has stopped. It installs at a
  // quit, which asks first, or when the person chooses to restart: never by itself.
  updater = policy.disableAutoUpdate ? null : createUpdater(anyUnsaved, lifecycle?.beforeInstall);
  if (updater)
    updater.onChange = (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:state', state);
    };
  const updates = () => {
    if (!updater) throw managed('Updating');
    return updater;
  };
  handle('update:check', () => updates().check());
  handle('update:get', () => updates().state);
  handle('update:install', () => updates().install());
  // Signs in, or checks a sign-in covers these scopes. The page learns who signed in, never the token.
  handle('auth:microsoft', async (clientId, tenant, scopes, interactive) => {
    if (policy.disableMicrosoftSignIn) throw managed('Microsoft sign-in');
    if (typeof clientId !== 'string' || !clientId) throw new Error('Microsoft sign-in is not configured for this app.');
    const list = Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : [];
    const result = await auth.microsoft(clientId, typeof tenant === 'string' && tenant ? tenant : 'common', list, interactive === true);
    return result ? { email: result.email, name: result.name, expiresAt: result.expiresAt } : null;
  });
  // Every OneDrive call from the page goes through the broker, which holds the token (docs/SECURITY-HARDENING.md, E2).
  const brokers = new Map<string, GraphBroker>();
  handle('graph:request', (clientId, tenant, request) => {
    if (policy.disableMicrosoftSignIn) throw managed('Microsoft sign-in');
    if (typeof clientId !== 'string' || !clientId || !request || typeof request !== 'object') throw new Error('That request is not allowed.');
    const t = typeof tenant === 'string' && tenant ? tenant : 'common';
    const key = `${clientId} ${t}`;
    let broker = brokers.get(key);
    if (!broker) {
      broker = new GraphBroker((scopes) => auth.microsoft(clientId, t, scopes, false).then((r) => r?.accessToken ?? null, () => null));
      brokers.set(key, broker);
    }
    return broker.request(request as GraphRequest);
  });
  // Time stamp servers and revocation checks for digital signatures (pki.ts). The session of their own
  // keeps nothing and only answers which proxy the system (or Preferences › Signature) names for an
  // address; a request through a proxy is made in a session with just that proxy (pki-net.ts).
  const pkiSession = session.fromPartition('redcolumn-pki');
  const pkiProxies = new ProxySessions();
  const pkiNetworkFile = path.join(app.getPath('userData'), 'pki-network.json');
  let savedNetwork: PkiNetwork = DEFAULT_NETWORK;
  try {
    savedNetwork = parsePkiNetwork(JSON.parse(await fs.readFile(pkiNetworkFile, 'utf8')));
  } catch {
    // None saved, or not valid any more: the system's settings.
  }
  await pkiSession.setProxy(proxyConfig(savedNetwork)).catch(() => pkiSession.setProxy({ mode: 'system' }));
  const pkiNetwork = pkiNetworkStore({
    initial: savedNetwork,
    file: pkiNetworkFile,
    apply: async (n) => {
      await pkiSession.setProxy(proxyConfig(n));
      await pkiSession.closeAllConnections();
      await pkiProxies.closeAllConnections();
    },
    save: (json) => writeAtomic(pkiNetworkFile, json),
  });
  const pkiTransport = routedTransport({ internal: () => pkiNetwork.get().internal, resolveProxy: (url) => pkiSession.resolveProxy(url), proxied: electronTransport(pkiProxies) });
  handle('pki:fetch', (url, body, type) => pkiRequest(url, body, type, pkiTransport, pkiNetwork.get().internal));
  handle('pki:network', () => pkiNetwork.get());
  handle('pki:set-network', (raw) => pkiNetwork.set(raw));
  // The root CAs Node ships (Mozilla's list), so a card's chain can be checked up to a known root.
  handle('pki:roots', () => [...tls.rootCertificates]);
  // Installed fonts, for text set in the person's own choice of font: ids only, never paths (fonts.ts).
  const systemFonts = new SystemFonts(systemFontDirs());
  handle('fonts:list', () => systemFonts.list());
  handle('fonts:read', (id) => systemFonts.read(id));
  // Revu's settings folders, for the Revu migration wizard: library files only, ids and relative paths (revuSettings.ts).
  const revuSettings = new RevuSettings(revuSettingsRoot());
  handle('revu:scan', () => revuSettings.scan());
  handle('revu:read', (id) => revuSettings.read(id));
  // Smart cards and USB tokens (token.ts), run in the card service (token-host.ts) so a card
  // waiting for its PIN never freezes the windows. Drivers are only ever picked here, in a native dialog.
  const tokens = new TokenClient(() => {
    const child = utilityProcess.fork(path.join(__dirname, 'token-host.js'), [], { serviceName: 'redcolumn card service' });
    return {
      post: (message) => child.postMessage(message),
      onMessage: (listener) => void child.on('message', listener),
      onExit: (listener) => void child.once('exit', listener),
      kill: () => void child.kill(),
    };
  }, { storeFile: path.join(app.getPath('userData'), 'token-drivers.json') });
  handle('token:modules', () => tokens.modules());
  handle('token:add-module', async () => {
    const options: Electron.OpenDialogOptions = {
      title: t('Choose the card’s PKCS#11 driver'),
      defaultPath: startDir(),
      properties: ['openFile'],
      filters: [{ name: t('PKCS#11 driver'), extensions: process.platform === 'win32' ? ['dll'] : process.platform === 'darwin' ? ['dylib', 'so'] : ['so'] }],
    };
    const win = mainWindow;
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    rememberDir(result.filePaths[0]);
    return tokens.addModule(result.filePaths[0]);
  });
  handle('token:remove-module', (id) => {
    if (typeof id === 'string') return tokens.removeModule(id);
  });
  handle('token:certificates', () => tokens.certificates());
  handle('token:sign', (ref, hash, data, pin) => tokens.sign(ref, hash, data, pin));
  handle('auth:microsoft-account', (clientId) => {
    if (policy.disableMicrosoftSignIn || typeof clientId !== 'string' || !clientId) return null;
    return auth.microsoftAccount(clientId);
  });
  // Projects on a folder this computer syncs (docs/SECURITY-HARDENING.md, E3). The page gets IDs, never paths.
  const foldersFile = path.join(app.getPath('userData'), 'project-folders.json');
  const savedFolders = await fs
    .readFile(foldersFile, 'utf8')
    .then((t) => JSON.parse(t) as { owner?: string; roots?: Record<string, string> })
    .catch(() => ({}) as { owner?: string; roots?: Record<string, string> });
  const folders = new FolderStore(savedFolders.roots ?? {}, savedFolders.owner);
  const saveFolders = () => fs.writeFile(foldersFile, JSON.stringify({ owner: folders.owner, roots: folders.saved() }));
  if (!savedFolders.owner) await saveFolders().catch(() => undefined);
  const str = (v: unknown) => {
    if (typeof v !== 'string') throw new Error('That request is not allowed.');
    return v;
  };
  const bytes = (v: unknown) => {
    if (!(v instanceof Uint8Array)) throw new Error('That request is not allowed.');
    return v;
  };
  const props = (v: unknown) => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
  handle('folder:pick', async (purpose) => {
    const win = mainWindow;
    const titles: Record<string, string> = {
      open: t('Open a Project folder'),
      create: t('Choose where the Project folder goes'),
      'session-open': t('Open a Live Session folder'),
      'session-create': t('Choose a shared folder for the Live Session'),
    };
    const options = { title: titles[String(purpose)] ?? titles.create!, defaultPath: startDir(), properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    rememberDir(result.filePaths[0], true);
    const id = await folders.addRoot(result.filePaths[0]);
    await saveFolders();
    return { id, name: path.basename(result.filePaths[0]) };
  });
  handle('folder:list', (id) => folders.list(str(id)));
  handle('folder:download', (id) => folders.download(str(id)));
  handle('folder:create-folder', (parent, name) => folders.createFolder(str(parent), str(name)));
  handle('folder:create-file', (folder, name, body, p) => folders.createFile(str(folder), str(name), bytes(body), props(p)));
  handle('folder:update', (id, body) => folders.updateContent(str(id), bytes(body)));
  handle('folder:props', (id, p) => folders.updateProperties(str(id), props(p)));
  handle('folder:remove', (id) => folders.remove(str(id)));
  handle('folder:owned', (id) => folders.ownedByMe(str(id)));
  handle('folder:show', async (id) => void shell.openPath(await folders.folderPath(str(id))));
  // Ending a Live Session in a folder on this computer: only a session folder this install made, to the recycle bin.
  handle('folder:remove-session', async (id) => {
    await shell.trashItem(await folders.sessionFolderToRemove(str(id)));
    await saveFolders();
  });

  // Stapler / Combine: pick files or folders, pick an output folder, and write output PDFs without exposing paths.
  const staplerOutputDirs = new OutputDirAllowlist();
  handle('stapler:pick-files', async () => {
    const win = mainWindow;
    const options: Electron.OpenDialogOptions = {
      title: t('Add Files'),
      defaultPath: startDir(),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('PDF, pictures and drawings'), extensions: COMBINABLE_EXTENSIONS }],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    rememberDir(result.filePaths[0]!);
    return statStaplerFiles(allowlist, result.filePaths);
  });
  handle('stapler:pick-folder', async (includeSubfolders) => {
    const win = mainWindow;
    const options: Electron.OpenDialogOptions = {
      title: t('Add Files from Folder'),
      defaultPath: startDir(),
      properties: ['openDirectory'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    rememberDir(result.filePaths[0], true);
    return scanStaplerFolder(allowlist, result.filePaths[0], includeSubfolders === true);
  });
  handle('stapler:pick-output-dir', async () => {
    const win = mainWindow;
    const options: Electron.OpenDialogOptions = {
      title: t('Choose output folder'),
      defaultPath: startDir(),
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    rememberDir(result.filePaths[0], true);
    return { token: staplerOutputDirs.add(result.filePaths[0]), name: path.basename(result.filePaths[0]) };
  });
  handle('stapler:write-output', async (rawTarget, fileName, data) => {
    if (!rawTarget || typeof rawTarget !== 'object') throw new Error('That request is not allowed.');
    const tObj = rawTarget as { kind?: unknown; sourceToken?: unknown; dirToken?: unknown };
    let target: StaplerOutputTarget;
    if (tObj.kind === 'source' && typeof tObj.sourceToken === 'string') {
      target = { kind: 'source', sourceToken: tObj.sourceToken };
    } else if (tObj.kind === 'dir' && typeof tObj.dirToken === 'string') {
      target = { kind: 'dir', dirToken: tObj.dirToken };
    } else {
      throw new Error('That request is not allowed.');
    }
    return writeStaplerOutput(allowlist, staplerOutputDirs, target, str(fileName), bytes(data));
  });

  // Sync to Excel and Quantity Link on this computer. An open workbook is written through Excel (COM on Windows,
  // AppleScript on a Mac); a closed one as a file, with no Excel needed. The page gets IDs, never paths.
  // Policy can turn it off: the channels are then never registered, and the preload leaves `excel` out.
  if (!policy.disableExcelSync) {
    const excelFile = path.join(app.getPath('userData'), 'excel-links.json');
    const excel = await loadExcelLinks(excelFile);
    handle('excel:pick', async (suggestedName) => {
      const win = mainWindow;
      const name = `${str(suggestedName).replace(/[\\/:*?"<>|]/g, ' ').trim() || 'Markups'}.xlsx`;
      const options = { title: t('Choose where the Excel workbook goes'), defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: t('Excel Workbook'), extensions: ['xlsx'] }] };
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      const filePath = /\.xlsx$/i.test(result.filePath) ? result.filePath : `${result.filePath}.xlsx`;
      const id = excel.add(filePath, 'sync');
      await fs.writeFile(excelFile, JSON.stringify(excel.saved()));
      return { id, name: path.basename(filePath) };
    });
    handle('excel:write', (id, xlsx, table, extra, live) => writeWorkbook(excel.path(id, EXCEL_NEEDS.write), bytes(xlsx), checkTable(table), 'Markups', undefined, checkSheets(extra), checkLive(live)));
    // Two-way sync reads the sheet it wrote and the hidden sheet beside it, nothing else in the workbook.
    handle('excel:read', (id) => readWorkbookNow(excel.path(id, EXCEL_NEEDS.read), ['Markups', '_redcolumn']));
    // A comment register in the client's own file: the page picks the client's blank file, reads it to
    // place the rows, and Excel fills a copy in. The client's file itself is only ever read.
    handle('excel:pick-source', async () => {
      const win = mainWindow;
      const options = { title: t('Choose the client’s register file'), properties: ['openFile' as const], filters: [{ name: t('Excel Workbook'), extensions: ['xlsx'] }] };
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      const filePath = result.filePaths[0];
      if (result.canceled || !filePath || !/\.xlsx$/i.test(filePath)) return null;
      const data = await readSource(filePath);
      const id = excel.add(filePath, 'source');
      await fs.writeFile(excelFile, JSON.stringify(excel.saved()));
      return { id, name: path.basename(filePath), bytes: data };
    });
    handle('excel:read-source', (id) => readSource(excel.path(id, EXCEL_NEEDS.readSource), excel.has(id, 'source') ? 'register' : 'workbook'));
    // Quantity Link: the person picks a workbook of their own; the page reads it, and its cells are set
    // through Excel while it is open, or the page's updated copy replaces the file while it is closed.
    handle('excel:pick-existing', async () => {
      const win = mainWindow;
      const options = { title: t('Choose the workbook to link'), properties: ['openFile' as const], filters: [{ name: t('Excel Workbook'), extensions: ['xlsx'] }] };
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      const filePath = result.filePaths[0];
      if (result.canceled || !filePath || !/\.xlsx$/i.test(filePath)) return null;
      const data = await readSource(filePath, 'workbook');
      const id = excel.add(filePath, 'linked');
      await fs.writeFile(excelFile, JSON.stringify(excel.saved()));
      return { id, name: path.basename(filePath), bytes: data };
    });
    handle('excel:set-cells', (id, cells) => setCellsNow(excel.path(id, EXCEL_NEEDS.setCells), checkCells(cells)));
    handle('excel:replace', (id, data, base) => {
      if (typeof base !== 'string' || !/^[0-9a-f]{64}$/.test(base)) throw new Error('That request is not allowed.');
      return replaceWorkbook(excel.path(id, EXCEL_NEEDS.replace), bytes(data), base);
    });
    if (process.platform === 'win32')
      handle('excel:fill', async (sourceId, suggestedName, fill) => {
        const source = excel.path(sourceId, EXCEL_NEEDS.fillSource);
        const request = checkFill(fill);
        const win = mainWindow;
        const name = `${str(suggestedName).replace(/[\\/:*?"<>|]/g, ' ').trim() || 'Comment register'}.xlsx`;
        const options = { title: t('Save the filled-in register'), defaultPath: path.join(path.dirname(source), name), filters: [{ name: t('Excel Workbook'), extensions: ['xlsx'] }] };
        const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return null;
        const filePath = /\.xlsx$/i.test(result.filePath) ? result.filePath : `${result.filePath}.xlsx`;
        await fillWorkbook(source, filePath, request);
        const id = excel.add(filePath);
        await fs.writeFile(excelFile, JSON.stringify(excel.saved()));
        return { id, name: path.basename(filePath) };
      });
    handle('excel:open', async (id) => {
      const failed = await shell.openPath(excel.path(id));
      if (failed) throw new Error(failed);
    });
    handle('excel:show', (id) => shell.showItemInFolder(excel.path(id)));
  }

  // "Encrypt local data" (docs/SECURITY-HARDENING.md, E4): one key per install, stored only
  // encrypted by the system key store, handed to the app's own page.
  const keyFile = path.join(app.getPath('userData'), 'local-data-key.bin');
  handle('local:key', async () => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer has no system key store, so local data cannot be encrypted.');
    const saved = await fs.readFile(keyFile).catch(() => null);
    if (saved) return Buffer.from(safeStorage.decryptString(saved), 'base64');
    const key = randomBytes(32);
    await fs.writeFile(keyFile, safeStorage.encryptString(key.toString('base64')), { mode: 0o600, flag: 'wx' }).catch(async (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    const stored = await fs.readFile(keyFile);
    return Buffer.from(safeStorage.decryptString(stored), 'base64');
  });

  handle('auth:sign-out', (provider) => {
    if (provider === 'microsoft') for (const broker of brokers.values()) broker.reset();
    if (provider === 'microsoft') return auth.signOut(provider);
  });

  // Review servers (servers.ts): refresh tokens stay encrypted in main process via safeStorage.
  handle('servers:list', () => servers.list());
  handle('servers:add', (origin) => servers.add(str(origin)));
  // `server` names one: an ordinary server by its origin, a hosted one by `host:<hostId>` (DesktopServers checks).
  handle('servers:remove', (server) => servers.remove(str(server)));
  handle('servers:select', (server) => servers.select(server === null || server === undefined ? null : str(server)));
  handle('servers:sign-in', (server) => servers.signIn(str(server)));
  // In-app sign-in, for hosted servers only (DesktopServers checks). Tokens stay here: the page is told who signed in.
  handle('servers:sign-in-direct', (server, email, password) => servers.signInDirect(str(server), str(email), str(password)));
  handle('servers:sign-in-code', (server, challengeToken, code) => servers.signInCode(str(server), str(challengeToken), str(code)));
  handle('servers:sign-out', (server) => servers.signOut(str(server)));
  handle('servers:locate', (server) => servers.locate(str(server)));
  handle('servers:identify', (server) => servers.identify(str(server)));
  handle('servers:access-token', (server, forceRefresh) => servers.getAccessToken(str(server), { forceRefresh: forceRefresh === true }));
  const reloadAll = () => {
    const pages = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed()).map((win) => win.webContents);
    reloadPages(pages, () => servers.pagesReloading());
  };
  ipcMain.handle('servers:reload', (event) => {
    if (!windows.has(event.sender) || !fromApp(event)) throw new Error('Denied');
    reloadAll();
  });

  // Joining a shared workspace from an invite link (join.ts). The link's token and the sign-in tokens
  // stay here; a window is given only what it shows.
  const joining = (channel: string, fn: (pages: JoinPages, page: Electron.WebContents, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!windows.has(event.sender) || !fromApp(event)) throw new Error('Denied');
      return fn(joinPages!, event.sender, ...args);
    });
  };
  joining('join:state', (pages, page) => pages.state(page));
  joining('join:read', (pages, page, text) => pages.read(page, str(text)));
  joining('join:connect', (pages, page) => pages.run(page, (join) => join.connect()));
  joining('join:create', (pages, page, name, email, password) => {
    const input = { name: str(name), email: str(email), password: str(password) };
    return pages.run(page, (join) => join.create(input));
  });
  joining('join:sign-in', (pages, page, email, password) => {
    const input = { email: str(email), password: str(password) };
    return pages.run(page, (join) => join.signIn(input));
  });
  joining('join:code', (pages, page, code) => {
    const input = str(code);
    return pages.run(page, (join) => join.code(input));
  });
  joining('join:restart', (pages, page) => pages.run(page, (join) => join.restart()));
  joining('join:save', (pages, page) => pages.run(page, (join) => join.save()));
  joining('join:accept', (pages, page) => pages.run(page, (join) => join.accept()));
  joining('join:cancel', (pages, page) => pages.run(page, (join) => join.cancel()));
  // A newly added server is in the pages' content security policy only once they are loaded again.
  ipcMain.handle('join:reload', (event) => {
    if (!windows.has(event.sender) || !fromApp(event)) throw new Error('Denied');
    // Changes a reload would lose, whether or not they are in a document that is shown.
    if (anyUnsaved() || [...windows.values()].some((w) => w.holdsOnlyCopy)) return false;
    reloadAll();
    return true;
  });

  // The endpoint file is shared with the person's running app, so a smoke run keeps its own.
  const assistantFile = smoke ? path.join(app.getPath('userData'), 'assistant.json') : endpointFile();
  const assistant = new AssistantService(assistantFile, (method, params) => askPage(() => mainWindow, method, params));
  ipcMain.on('assistant:result', (event, body) => {
    if (!windows.has(event.sender) || !fromApp(event)) return;
    takeAssistantResult(body);
  });
  const assistantDir = app.isPackaged ? path.join(process.resourcesPath, 'assistant') : path.join(__dirname, 'assistant');
  const script = path.join(assistantDir, 'mcp-cli.js');
  const launch = () => mcpLaunch(process.execPath, script, app.isPackaged ? assistantNodePath(assistantDir) : undefined);
  handle('assistant:get', () => {
    const current = assistant.current();
    return { enabled: current.enabled, ...launch() };
  });
  handle('assistant:set', async (on) => {
    if (on === true && policy.disableAssistant) throw managed('The MCP server');
    const current = await assistant.setEnabled(on === true);
    return { enabled: current.enabled, ...launch() };
  });
  // Under a policy that turns the MCP server off it never listens, whatever the person last chose.
  if (!policy.disableAssistant) await assistant.restore();
  // will-quit, not before-quit: a quit stopped by the unsaved-changes question must leave the assistant running.
  app.on('will-quit', () => {
    cancelAssistantCalls();
    assistant.suspend();
  });
  app.on('before-quit', () => {
    quitting = true;
    // The windows are asked to close before this runs. A quit one of them held off is over, and must
    // not turn a later close into a quit. (A window remembers in closeQuits that it was part of one.)
    setImmediate(() => {
      if (!leaving) quitting = false;
    });
  });

  // Print to redcolumn (the print dialog's PDF menu), for the installed Mac app only.
  const printApp = smoke || process.env.RECOLUMN_E2E === '1' ? null : pdfServiceApp({ platform: process.platform, packaged: app.isPackaged, execPath: process.execPath });
  const writePdfService = () => {
    if (!printApp) return;
    const services = path.join(app.getPath('home'), 'Library', 'PDF Services');
    const printed = path.join(app.getPath('documents'), 'redcolumn', 'Printed');
    void installPdfService(services, printApp, printed).catch((err) => console.warn('PDF Services:', err));
  };
  writePdfService();

  // The hot folder (Documents/redcolumn/Hot Folder): watched when the person has made it, as a real
  // folder (not a link). Files saved there (by Microsoft Print to PDF, a plotter driver or a scanner) open here.
  const hotDir = path.join(app.getPath('documents'), 'redcolumn', 'Hot Folder');
  let hot: HotFolder | null = null;
  if (!smoke && process.env.RECOLUMN_E2E !== '1' && (await fs.lstat(hotDir).then((s) => s.isDirectory() && !s.isSymbolicLink()).catch(() => false))) {
    hot = new HotFolder({
      dir: hotDir,
      open: (file) => openInApp(file),
      convert: async (file) => {
        // LibreOffice is looked for each time, so installing it (as the dialog says) works without a restart.
        const result = await convertOfficeBeside(file, findSoffice());
        if (result.ok) return result.pdf;
        void officeFailed(file, result);
        return null;
      },
    });
    hot.start();
  }
  app.on('will-quit', () => {
    hot?.stop();
    stopOfficeConversions();
  });
  // The hot folder's settle time and poll interval (Preferences › Import/Export › Hot Folder), kept within bounds.
  ipcMain.on('hotFolder:timing', (event, value) => {
    if (!windows.get(event.sender) || !fromApp(event)) return;
    const timing = checkHotFolderTiming(value);
    if (timing) hot?.configure(timing);
  });
  // Finder Quick Actions (Combine, Convert, Open in redcolumn) for the installed Mac app, written in
  // the interface language once the page has sent its translations (it does so at every start).
  const finderApp = smoke || process.env.RECOLUMN_E2E === '1' ? null : quickActionsApp({ platform: process.platform, packaged: app.isPackaged, execPath: process.execPath });
  // The page's translations of the text the main process shows (dialog titles and the like).
  ipcMain.on('ui:strings', (event, strings) => {
    if (!windows.get(event.sender) || !fromApp(event)) return;
    if (!setStrings(strings)) return;
    if (lifecycle) {
      // The words are taken at once, before the file is written.
      void saveStrings(stringsFile, strings).catch(() => undefined);
      lifecycle.redraw();
    }
    writePdfService();
    if (finderApp) void refreshQuickActions(app.getPath('home'), finderApp, t).catch((err) => console.warn('Finder Quick Actions:', err));
  });
  // Unsaved changes: the page says whether it has any; closing the window then asks the page first.
  ipcMain.on('window:unsaved', (event, on) => {
    const state = windows.get(event.sender);
    if (!state || !fromApp(event)) return;
    state.unsaved = on === true;
  });
  // The page's theme: the title-bar buttons are drawn over it, so their symbols must contrast.
  ipcMain.on('window:only-copy', (event, on) => {
    const state = windows.get(event.sender);
    if (!state || !fromApp(event)) return;
    state.holdsOnlyCopy = on === true;
  });
  ipcMain.on('window:theme-symbols', (event, color) => {
    const state = windows.get(event.sender);
    if (!state || !fromApp(event)) return;
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return;
    if (process.platform === 'win32') state.win.setTitleBarOverlay({ color: '#00000000', symbolColor: color, height: 36 });
  });
  ipcMain.on('window:close', (event) => {
    const state = windows.get(event.sender);
    if (!state || !fromApp(event)) return;
    state.confirmed = true;
    if (state.closeQuits) app.quit();
    else state.win.close();
  });
  // A tab dragged out of a window (or "Move to New Window"): the document opens in a window of its own,
  // at the pointer. A document with changes, or none on disk, travels as its current contents;
  // a file is only ever named by a token this app already holds.
  const MAX_TRANSFER = 1024 * 1024 * 1024;
  ipcMain.handle('window:detach', (event, token: unknown, name: unknown, contents: unknown, dirty: unknown) => {
    if (!windows.has(event.sender) || !fromApp(event) || typeof token !== 'string' || typeof name !== 'string') return false;
    if (token && !allowlist.get(token)) return false;
    const bytes = contents === null || contents === undefined ? null : contents instanceof Uint8Array ? contents : null;
    if ((contents !== null && contents !== undefined && !bytes) || (bytes && bytes.byteLength > MAX_TRANSFER) || (!token && !bytes)) return false;
    const at = screen.getCursorScreenPoint();
    const item: LaunchItem = { token, name: path.basename(name) || 'Document.pdf' };
    if (bytes) {
      item.transfer = randomUUID();
      item.dirty = dirty === true;
      transfers.set(item.transfer, bytes);
    }
    createWindow({ x: Math.max(0, at.x - 200), y: Math.max(0, at.y - 20), open: item });
    return true;
  });
  ipcMain.handle('window:take-transfer', (event, id: unknown) => {
    if (!windows.has(event.sender) || !fromApp(event) || typeof id !== 'string') return null;
    const bytes = transfers.get(id) ?? null;
    transfers.delete(id);
    return bytes;
  });

  app.on('web-contents-created', (_event, contents) => harden(contents));
  if (plan === 'background') void lifecycle!.startAtSignIn(forgetLoginItem);
  if (plan !== 'background' || askedForWindow) createWindow();
  appStarted = true;
  // Invite links, the one the app was started with included. The window asks what to show as it loads.
  joinLinks.listen((result) => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    const owner = joinPages!.opened(result, mainWindow!.webContents);
    const win = [...windows.values()].find((w) => w.win.webContents === owner)?.win;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  // open-file from here on (Finder Open With on a running app): to the front window, or a new one if all were closed.
  openFiles.start((filePath) => {
    if (isOfficeFile(filePath)) void openOfficeFiles([filePath]);
    else openIntoWindow(focusedLaunches, () => createWindow(), () => quitting, filePath);
  });
  noteArgv(process.argv);
  for (const argv of waitingArgv.splice(0)) focusedLaunches()?.noteArgv(argv);
  // A moment after launch, so the check never competes with the page loading.
  if (updater && app.isPackaged && !smoke) setTimeout(() => void updater?.check(), 5000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

function createWindow(child?: { x: number; y: number; open: LaunchItem }) {
  // The e2e suite runs the real app on the person's desktop. In the background it opens off-screen,
  // out of the taskbar and never takes focus, so the machine stays usable while it runs.
  const background = process.env.RECOLUMN_E2E === '1' && process.env.RECOLUMN_E2E_FOREGROUND !== '1';
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const bounds = windowStateStore?.resolve(displays, primaryWorkArea) ?? { width: 1440, height: 900, maximized: false };
  const shouldMaximize = !background && !child && bounds.maximized === true;
  const position = background
    ? { x: -32000, y: -32000, skipTaskbar: true }
    : child
      ? { x: child.x, y: child.y }
      : bounds.x !== undefined && bounds.y !== undefined
        ? { x: bounds.x, y: bounds.y }
        : {};
  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...position,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'redcolumn',
    // The taskbar and window icon on Windows and Linux (an installed Windows app also has it in the
    // exe). macOS takes the Dock icon from the app bundle.
    icon: path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    // Windows: no native title bar. The page's menu bar fills that strip and the system window
    // buttons are drawn over its right end (see the .titlebar-overlay rules in styles.css). The overlay
    // is transparent so the menu bar's gradient shows behind the buttons.
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#00000000', symbolColor: '#e7ecf5', height: 36 } } : {}),
    // macOS: the same, with the traffic-light buttons drawn over the left end of the menu bar
    // (see the .titlebar-mac rules in styles.css), so there is one bar instead of two (#557).
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 12 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // An off-screen window counts as hidden; without this its timers and rendering would be throttled.
      ...(background ? { backgroundThrottling: false } : {}),
    },
  });
  mainWindow = win;
  lifecycle?.watch(win);
  // Each window has its own queue; files opened from outside go to the one in front.
  const queue = new LaunchQueue(allowlist);
  const state: WindowState = { win, unsaved: false, holdsOnlyCopy: false, confirmed: false, hung: false, closeQuits: false, launches: queue };
  const contents = win.webContents;
  windows.set(contents, state);
  queue.attach(win);
  if (child) queue.open(child.open);
  let shown = false;
  const captureBounds = (): SavedWindowState | null => {
    if (win.isDestroyed()) return null;
    const maximized = win.isMaximized();
    const rect = maximized || win.isMinimized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(MIN_WINDOW_WIDTH, Math.round(rect.width)),
      height: Math.max(MIN_WINDOW_HEIGHT, Math.round(rect.height)),
      maximized,
    };
  };
  const noteBounds = () => {
    if (background || !shown || !windowStateStore || win.isDestroyed() || win.isMinimized()) return;
    const next = captureBounds();
    if (next) windowStateStore.update(next);
  };
  win.on('resize', noteBounds);
  win.on('move', noteBounds);
  win.on('maximize', noteBounds);
  win.on('unmaximize', noteBounds);
  win.on('focus', () => (mainWindow = win));
  if (process.platform === 'darwin') {
    // Full screen hides the traffic lights, so the page drops the space it keeps for them.
    const sendFullScreen = () => {
      if (!contents.isDestroyed()) contents.send('window:fullscreen', win.isFullScreen());
    };
    win.on('enter-full-screen', sendFullScreen);
    win.on('leave-full-screen', sendFullScreen);
    contents.on('did-finish-load', sendFullScreen);
  }
  win.once('ready-to-show', () => {
    if (background) {
      win.showInactive();
      return;
    }
    if (shouldMaximize) win.maximize();
    win.show();
    shown = true;
  });
  // With unsaved changes the page asks Save, Don't Save or Cancel for each document, and closes the
  // window itself when done. A page that crashed or hung cannot answer, so it does not hold the window open.
  win.on('unresponsive', () => (state.hung = true));
  win.on('responsive', () => (state.hung = false));
  win.webContents.on('render-process-gone', () => (state.unsaved = state.holdsOnlyCopy = false));
  win.on('close', (event) => {
    state.closeQuits = quitting;
    if (!background && shown && windowStateStore) {
      const next = win.isMinimized() ? undefined : captureBounds() ?? undefined;
      windowStateStore.flushSync(next);
    }
    if (state.confirmed || !state.unsaved || state.hung || win.webContents.isCrashed()) return;
    event.preventDefault();
    win.webContents.send('window:close-request');
  });
  win.on('closed', () => {
    windows.delete(contents);
    joinPages?.closed(contents);
    if (mainWindow === win) mainWindow = [...windows.values()].find((w) => !w.win.isDestroyed())?.win ?? null;
  });
  if (isDev()) void win.loadURL(DEV_ORIGIN);
  else void win.loadURL('app://redcolumn/index.html');
  if (smoke) smokeTest(win);
}

/**
 * Prints what the packaged page can do, then exits. Fails when the app did not render: a page
 * that loads but throws during startup is the failure this exists to catch.
 */
function smokeTest(win: BrowserWindow) {
  const errors: string[] = [];
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error') errors.push(details.message);
  });
  win.webContents.once('did-finish-load', () => {
    void win.webContents
      .executeJavaScript(`new Promise((resolve) => {
        const started = Date.now();
        const poll = () => {
          const rendered = (document.getElementById('root')?.childElementCount ?? 0) > 0;
          if (rendered || Date.now() - started > 15000) resolve({ rendered, origin: location.origin, title: document.title, secure: isSecureContext, open: typeof showOpenFilePicker, save: typeof showSaveFilePicker, dir: typeof showDirectoryPicker, launch: typeof window.launchQueue?.setConsumer, desktop: !!window.redcolumn, nativeFiles: window.redcolumn?.nativeFiles ?? false, printMode: window.redcolumn?.printMode ?? null });
          else setTimeout(poll, 100);
        };
        poll();
      })`)
      .then((info: { rendered: boolean }) => {
        console.log(JSON.stringify({ ...info, errors: errors.map(redactJoinLinks) }));
        app.exit(info.rendered && !errors.length ? 0 : 1);
      })
      .catch((err) => {
        console.error(redactJoinLinks(String(err instanceof Error ? err.stack : err)));
        app.exit(1);
      });
  });
}

app.on('window-all-closed', () => {
  // While hosting, the app stays on in the notification area (host/residency.ts).
  if (process.platform !== 'darwin' && !lifecycle?.lastWindowClosed()) app.quit();
});
